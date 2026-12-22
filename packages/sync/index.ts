import {
  type Bytes,
  build,
  check,
  hash,
  hex,
  type PartId,
  parse,
  validKey,
} from '../core/layout.ts'
import { type IndexableStore, type Progress, version } from '../core/store.ts'
export type Source = (file: string, tag?: string) => Promise<Bytes>
export function remote(index: string, base: string): Source {
  return async (file, tag) => {
    const url = new URL(tag ? base.replace('{version}', version(tag) && tag) + file : index)
    check(url.protocol === 'https:' && !url.username && !url.password)
    const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) })
    if (!res.ok || !res.body) throw new Error(`upstream ${res.status}`)
    const limit = file.startsWith('sentences/') ? 4 * 1024 * 1024 : 65536
    const stream = res.body.getReader()
    const chunks: Bytes[] = []
    let size = 0
    while (true) {
      const { done, value } = await stream.read()
      if (done) break
      size += value.length
      if (size > limit) {
        await stream.cancel()
        throw new Error('source too large')
      }
      chunks.push(value)
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.length
    }
    return bytes
  }
}
export const upstream = remote(
  'https://sentences-bundle.hitokoto.cn/version.json',
  'https://cdn.jsdelivr.net/gh/hitokoto-osc/sentences-bundle@v{version}/',
)
type FileEntry = { path: string; size: number; sha256: string }
type Manifest = {
  protocol_version: string
  bundle_version: string
  updated_at: number
  categories: FileEntry
  sentences: (FileEntry & { key: string })[]
}
function digest(record: FileEntry) {
  check(
    Number.isSafeInteger(record.size) &&
      record.size > 0 &&
      record.size <= 4194304 &&
      typeof record.sha256 === 'string',
    'size',
  )
  const source = hex(Uint8Array.from(atob(record.sha256), (x) => x.charCodeAt(0)))
  check(source.length === 64, 'integrity')
  return source
}
export function manifest(bytes: Bytes) {
  const m: Manifest = parse(bytes)
  check(m.protocol_version === '1.0.1', 'protocol')
  version(m.bundle_version)
  check(
    Number.isSafeInteger(m.updated_at) && m.categories.path === './categories.json',
    'categories',
  )
  digest(m.categories)
  check(Array.isArray(m.sentences) && m.sentences.length > 0 && m.sentences.length <= 32)
  const keys = new Set<string>()
  const items = m.sentences.map((r) => {
    check(validKey(r.key) && r.path === `./sentences/${r.key}.json` && !keys.has(r.key), 'path')
    keys.add(r.key)
    return { key: r.key, source: digest(r) }
  })
  return { m, items }
}
export function rows(part: PartId, bytes: Bytes) {
  const list = parse(bytes)
  check(Array.isArray(list), 'rows')
  const uint = (n: number) => Number.isInteger(n) && n >= 0 && n <= 0xffffffff
  return list.map((r) => {
    check(r.type === part.key, 'category mismatch')
    check([r.id, r.length, r.creator_uid, r.reviewer].every(uint), 'integer')
    check(
      [r.uuid, r.hitokoto, r.from, r.creator, r.commit_from, r.created_at].every(
        (s) => typeof s === 'string',
      ) &&
        (r.from_who === null || typeof r.from_who === 'string'),
      'field',
    )
    const {
      id,
      uuid,
      hitokoto,
      type,
      from,
      from_who,
      creator,
      creator_uid,
      reviewer,
      commit_from,
      created_at,
      length,
    } = r
    return {
      id,
      uuid,
      hitokoto,
      type,
      from,
      from_who,
      creator,
      creator_uid,
      reviewer,
      commit_from,
      created_at,
      length,
    }
  })
}
class IntegrityError extends Error {}
async function download(src: Source, entry: FileEntry, v: string) {
  const file = entry.path.slice(2)
  const bytes = await src(file, v)
  if (bytes.length === entry.size && (await hash(bytes)) === digest(entry)) return bytes
  // A single stale CDN response must not poison a candidate.
  const again = await src(file, v)
  if ((await hash(again)) !== (await hash(bytes))) throw new Error('unstable source')
  throw new IntegrityError('confirmed integrity mismatch')
}
export async function step(s: IndexableStore, src: Source, split = false) {
  const base = await s.readHead(),
    h = base.head
  check(h, 'initialize store first')
  if (h.paused) return 'paused'
  const pending = h.pending
  const bytes = await src('version.json', pending?.version)
  const md = await hash(bytes)
  let issueVersion: string | null = null
  if (h.quarantined.some((q) => q.digest === md)) return 'quarantined'
  async function invalid(reason: string): Promise<never> {
    await s.commit(base, {
      kind: 'quarantine',
      entry: { version: issueVersion, digest: md, reason, at: Date.now() },
    })
    throw new Error(reason)
  }
  const verified = (entry: FileEntry, v: string) =>
    download(src, entry, v).catch((err) => {
      if (err instanceof IntegrityError) return invalid(err.message)
      throw err
    })
  let info: ReturnType<typeof manifest>
  try {
    info = manifest(bytes)
  } catch {
    // A bad path or protocol may still carry a well-formed version.
    try {
      const candidate = parse(bytes)?.bundle_version
      version(candidate)
      issueVersion = candidate
    } catch {
      // Unknown versions must survive automatic quarantine pruning.
    }
    return invalid('invalid manifest')
  }
  const { m, items } = info,
    v = m.bundle_version
  const checkpoint = (progress: Progress) => s.commit(base, { kind: 'checkpoint', progress })
  issueVersion = v
  if (!pending || pending.digest !== md) {
    if (pending && version(v) <= version(pending.version)) throw new Error('manifest drift')
    if (h.floor && version(v) <= version(h.floor)) {
      if (h.active?.version === v && h.active.digest !== md) return invalid('version collision')
      if (Date.now() - h.checked >= 3600000) await s.commit(base, { kind: 'observe' })
      return 'idle'
    }
    check((await hash(await src('version.json', v))) === md, 'tag not ready')
    const categories = await verified(m.categories, v)
    let order: string[]
    try {
      order = parse(categories).map((item: { key: string }) => item.key)
      check(order.length === items.length && items.every((i) => order.includes(i.key)))
    } catch {
      return invalid('categories')
    }
    return checkpoint({ version: v, digest: md, updated: m.updated_at, items, order, refs: [] })
  }
  if (pending.ready) return s.commit(base, { kind: 'publish', target: pending.ready })
  const i = pending.refs.length
  if (i === items.length) {
    if (!pending.refs.some((ref) => ref.count > 0)) return invalid('empty bundle')
    return checkpoint({ ...pending, ready: await s.seal(pending) })
  }
  const id = items[i]
  let ref = await s.probePart(id)
  if (!ref) {
    const raw = pending.raw ? await s.readRaw(id) : await verified(m.sentences[i], v)
    if (split && !pending.raw) {
      await s.stageRaw(id, raw)
      return checkpoint({ ...pending, raw: true })
    }
    let part: Awaited<ReturnType<typeof build>>
    try {
      part = await build(id, rows(id, raw))
    } catch {
      return invalid(`invalid category ${id.key}`)
    }
    ref = await s.stage(part)
  }
  return checkpoint({ ...pending, raw: false, refs: [...pending.refs, ref] })
}
export async function sync(s: IndexableStore, src: Source) {
  for (let i = 0; i < 100; i++) {
    const result = await step(s, src)
    if (result === 'idle') return
    check(result === 'applied' || result === 'conflict', result)
  }
  throw new Error('sync step limit')
}
