import {
  type Block,
  type Bytes,
  type build,
  check,
  decodeIndex,
  embeddedSnapshot,
  encodeIndex,
  get,
  hash,
  join,
  lazyIndex,
  locate,
  type Part,
  type PartId,
  type Plan,
  pack,
  path,
  type Ref,
  type RowRef,
  type Snapshot,
  slice,
  unpack,
} from './layout.ts'
import {
  type Control,
  control,
  type Issue,
  type Progress,
  partMetadata,
  snapshotMetadata,
  validated,
  validVersion,
} from './schema.ts'

export interface Backend {
  head(): Promise<{ bytes: Bytes; token: string } | null>
  swap(token: string | null, bytes: Bytes, revision: string): Promise<boolean>
  read(key: string, range?: Block): Promise<Bytes | null>
  stat(key: string): Promise<{ size: number; sha: string } | null>
  create(key: string, bytes: Bytes, sha: string, blocks?: Block[]): Promise<void>
}
export type { Progress }

type Head = Control & { active: Snapshot | null }
export type Base = { head: Head | null; token: string | null; encoded?: Bytes }
type Change =
  | { kind: 'init' | 'resume' | 'observe' }
  | { kind: 'defer'; retry: NonNullable<Control['retry']> }
  | { kind: 'checkpoint'; progress: Progress }
  | { kind: 'publish' | 'rollback'; target: string }
  | { kind: 'quarantine'; entry: Issue }
  | { kind: 'clear_quarantine'; digest: string }
export type PublicView = Pick<Head, 'active' | 'previous'> & {
  sync: {
    state: string
    target_version: string | null
    completed: number
    total: number
    checked_at: number | null
    degraded: boolean
  }
}
export interface SnapshotReader {
  open(): Promise<PublicView | null>
  resolve(id: string): Promise<Snapshot>
  readRow(view: Snapshot, at: RowRef): Promise<Bytes>
}
export interface IndexableStore extends SnapshotReader {
  readHead(): Promise<Base>
  probePart(id: PartId): Promise<Ref | null>
  readPartIndex(ref: Ref): Promise<Part>
  stage(part: Awaited<ReturnType<typeof build>>): Promise<Ref>
  stageRaw(id: PartId, bytes: Bytes): Promise<void>
  readRaw(id: PartId): Promise<Bytes>
  seal(p: Progress): Promise<string>
  commit(base: Base, change: Change): Promise<'applied' | 'conflict'>
}
export function version(v: string) {
  check(validVersion(v), 'version')
  return v
    .split('.')
    .map((x) => x.padStart(9, '0'))
    .join('')
}
const newer = (v: string, base: string | null) => !base || version(v) > version(base)
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
function validate(p: Progress) {
  version(p.version)
  check(
    p.items.length > 0 &&
      p.items.length === p.order.length &&
      new Set(p.order).size === p.order.length,
    'categories',
  )
  check(
    new Set(p.items.map((i) => i.key)).size === p.items.length &&
      p.items.every((i) => p.order.includes(i.key)),
  )
  check(
    p.refs.length <= p.items.length && p.refs.every((r, i) => path(r) === path(p.items[i])),
    'references',
  )
}
async function snapshot(id: string, b: Bytes, embedded?: { verified: Snapshot | null }) {
  check(b.length <= 32768 && (await hash(b)) === id, 'snapshot id')
  // The content address covers the complete, previously validated SNAP envelope.
  if (embedded?.verified?.id === id) return embedded.verified
  const { meta, body } = embedded ? embeddedSnapshot(b) : await unpack('SNAP', b)
  const p = validated(snapshotMetadata, meta)
  validate(p)
  check(p.refs.length === p.items.length)
  let offset = 0,
    total = 0
  const parts = p.refs.map((r) => {
    const n = 8 + get(body, offset) * 4 + get(body, offset + 4) * 44
    const result = (embedded ? lazyIndex : decodeIndex)(body.subarray(offset, offset + n), r)
    offset += n
    total += r.count
    return result
  })
  check(offset === body.length && total > 0, 'empty snapshot')
  return { ...p, id, parts, total }
}
const refOf = ({ key, source, sha, size, count, index }: Ref) => ({
  key,
  source,
  sha,
  size,
  count,
  index,
})
const initial = (): Control => ({
  generation: '0',
  nonce: '',
  activeId: null,
  previous: null,
  floor: null,
  pending: null,
  paused: false,
  quarantined: [],
  checked: 0,
})
const required = (b: Bytes | null) => {
  check(b, 'missing object')
  return b
}
const keyFor = (id: string) => {
  check(/^[a-f0-9]{64}$/.test(id))
  return `indexes/${id}`
}
export function cache() {
  return {
    view: null as PublicView | null,
    time: 0,
    refresh: false,
    generation: -1n,
    damaged: new Set<string>(),
    blocks: new Map<string, Bytes>(),
    previous: new Map<string, { value: Snapshot; time: number }>(),
  }
}
export function store(db: Backend, c = cache()): IndexableStore {
  // Reads and successful writes share one generation fence. Neither a late read
  // nor a late CAS acknowledgement may revive an older (possibly withdrawn) view.
  function adopt(h: Head, time: number, refresh = false) {
    const generation = BigInt(h.generation)
    if (generation < c.generation) return false
    const p = h.pending
    if (h.activeId !== c.view?.active?.id) c.damaged.clear()
    c.view = {
      active: h.active,
      previous: h.previous,
      sync: {
        state: h.paused ? 'paused' : p ? 'syncing' : h.quarantined.length ? 'quarantined' : 'idle',
        target_version: p?.version ?? null,
        completed: p?.refs.length ?? 0,
        total: p?.items.length ?? 0,
        checked_at: h.checked || null,
        degraded: false,
      },
    }

    c.generation = generation
    c.time = time
    c.refresh = refresh
    return true
  }
  async function readHead() {
    const current = await db.head()
    if (!current) return { head: null, token: null }
    const { meta: raw, body } = await unpack('HEAD', current.bytes)
    const meta = validated(control, raw)
    const active = meta.activeId
      ? await snapshot(meta.activeId, body, { verified: c.view?.active ?? null })
      : null
    check(active || !body.length)
    return { head: { ...meta, active }, token: current.token, encoded: body }
  }
  async function resolve(id: string) {
    return snapshot(id, required(await db.read(keyFor(id))))
  }
  async function readPartIndex(ref: Ref) {
    const b = required(await db.read(`${path(ref)}.idx`))
    check((await hash(b)) === ref.index)
    const { meta, body } = await unpack('PART', b)
    check(same({ ...validated(partMetadata, meta), index: ref.index }, refOf(ref)))
    return decodeIndex(body, ref)
  }
  async function probePart(id: PartId) {
    const prefix = path(id),
      idx = await db.read(`${prefix}.idx`)
    if (!idx) return null
    const { meta, body } = await unpack('PART', idx)
    const ref: Ref = { ...validated(partMetadata, meta), index: await hash(idx) }
    check(path(ref) === prefix)
    decodeIndex(body, ref)
    const stat = await db.stat(`${prefix}.bin`)
    check(stat && stat.sha === ref.sha && stat.size === ref.size, 'part mismatch')
    return ref
  }
  async function readRow(s: Snapshot, r: RowRef) {
    const p = s.parts.find((x) => x.key === r.key)
    check(p && s.id === r.id, 'wrong snapshot')
    const i = locate(p, r.row),
      block = p.blocks[i]
    const key = `${path(p)}.bin`,
      tag = `${key}:${block.sha}`
    let bytes = c.blocks.get(tag)
    if (bytes) c.blocks.delete(tag)
    else {
      bytes = required(await db.read(key, block))
      check(bytes.length === block.size && (await hash(bytes)) === block.sha, 'corrupt block')
    }
    c.blocks.set(tag, bytes)
    if (c.blocks.size > 128) c.blocks.delete(c.blocks.keys().next().value as string)
    return slice(bytes, r.row - block.first, (p.blocks[i + 1]?.first ?? p.count) - block.first)
  }
  async function commit(base: Base, change: Change): Promise<'applied' | 'conflict'> {
    const old = base.head
    check((change.kind === 'init') === !old, 'initialization required')
    const { active, ...h } = old ?? { ...initial(), active: null }
    const now = Date.now()
    let data: Bytes | undefined
    let next = active
    switch (change.kind) {
      case 'init':
        break
      case 'observe':
        h.checked = now
        break
      case 'resume':
        h.paused = false
        break
      case 'clear_quarantine':
        h.quarantined = h.quarantined.filter((q) => q.digest !== change.digest)
        break
      case 'defer':
        check(!h.paused)
        h.retry = change.retry
        break
      case 'quarantine': {
        const issue = change.entry
        if (h.retry?.digest === issue.digest) delete h.retry
        const others = h.quarantined.filter((q) => q.digest !== issue.digest)
        if (others.length >= 16) h.paused = true
        else h.quarantined = [...others, issue]
        if (h.pending?.digest === issue.digest) h.pending = null
        break
      }
      case 'checkpoint': {
        const p = change.progress
        validate(p)
        check(
          !h.paused &&
            newer(p.version, h.floor) &&
            !h.quarantined.some((q) => q.digest === p.digest),
        )
        if (h.pending) {
          const prev = h.pending
          check(
            newer(p.version, prev.version) ||
              (same(plan(p), plan(prev)) &&
                same(prev.refs, p.refs.slice(0, prev.refs.length)) &&
                (!prev.ready || prev.ready === p.ready)),
            'stale progress',
          )
        }
        delete h.retry
        h.pending = p
        h.checked = now
        break
      }
      case 'publish': {
        const p = h.pending
        check(
          !h.paused &&
            p &&
            p.ready === change.target &&
            newer(p.version, h.floor) &&
            !h.quarantined.some((q) => q.digest === p.digest),
          'publish',
        )
        data = required(await db.read(keyFor(change.target)))
        const s = await snapshot(change.target, data)
        check(same(plan(s), plan(p)) && same(p.refs, s.parts.map(refOf)), 'candidate mismatch')
        h.previous = h.activeId
        next = s
        delete h.retry
        h.activeId = s.id
        h.floor = s.version
        // Pre-upgrade entries have no known version. Never guess their floor.
        h.quarantined = h.quarantined.filter((q) => !q.version || newer(q.version, s.version))
        h.pending = null
        h.checked = now
        break
      }
      case 'rollback': {
        check(active && h.previous === change.target)
        data = required(await db.read(keyFor(change.target)))
        const s = await snapshot(change.target, data)
        for (const part of s.parts) {
          const b = required(await db.read(`${path(part)}.bin`))
          check((await hash(b)) === part.sha, 'rollback target damaged')
        }
        h.withdrawn = active.digest
        next = s
        delete h.retry
        h.activeId = s.id
        h.previous = null
        h.pending = null
        h.paused = true
        break
      }
    }
    h.generation = String(BigInt(h.generation) + 1n)
    h.nonce = crypto.randomUUID()
    const body =
      data ??
      (active ? (base.encoded ?? (await serialize(active, active.parts))) : new Uint8Array())
    check(!active || data || (await hash(body)) === active.id)
    const bytes = await pack('HEAD', h, body)
    check(body.length <= 32768 && bytes.length - body.length - 48 <= 16384, 'head size')
    if (!(await db.swap(base.token, bytes, `${h.generation}:${h.nonce}`))) return 'conflict'
    adopt({ ...h, active: next }, Date.now(), true)
    return 'applied'
  }
  return {
    readHead,
    commit,
    async readRow(s, r) {
      const part = s.parts.find((p) => p.key === r.key)
      check(part && s.id === r.id, 'invalid row')
      const tag = `${s.id}:${r.key}:${locate(part, r.row)}`
      try {
        const b = await readRow(s, r)
        c.damaged.delete(tag)
        return b
      } catch (e) {
        if (s.id === c.view?.active?.id) c.damaged.add(tag)
        throw e
      }
    },
    readPartIndex,
    probePart,
    async open() {
      const now = Date.now()
      const status = (v: PublicView) =>
        c.damaged.size ? { ...v, sync: { ...v.sync, degraded: true } } : v
      if (!c.refresh && c.view && now - c.time < 30000) return status(c.view)
      try {
        const { head: h } = await readHead()
        if (!h) {
          check(c.generation < 0n, 'head disappeared')
          return null
        }
        const accepted = adopt(h, Date.now())
        const current = c.view
        check(current, 'missing cached view')
        if (!accepted) check(Date.now() - c.time <= 300000, 'stale head')
        return status(current)
      } catch (e) {
        if (!c.view || Date.now() - c.time > 300000) throw e
        return { ...c.view, sync: { ...c.view.sync, degraded: true } }
      }
    },
    async resolve(id) {
      const found = c.previous.get(id)
      if (found && Date.now() - found.time < 30000) return found.value
      const value = await resolve(id)
      c.previous.clear()
      c.previous.set(id, { value, time: Date.now() })
      return value
    },
    async stageRaw(id, b) {
      check((await hash(b)) === id.source)
      await db.create(`raw/${path(id)}`, b, id.source)
    },
    async readRaw(id) {
      const b = required(await db.read(`raw/${path(id)}`))
      check((await hash(b)) === id.source)
      return b
    },
    async stage({ ref, idx, body, blocks }) {
      const prefix = path(ref)
      await db.create(`${prefix}.bin`, body, ref.sha, blocks)
      await db.create(`${prefix}.idx`, idx, ref.index)
      const done = await probePart(ref)
      check(done && same(done, ref))
      return done
    },
    async seal(p) {
      validate(p)
      check(p.refs.length === p.items.length)
      const parts = []
      for (const r of p.refs) {
        const part = await readPartIndex(r)
        const stat = await db.stat(`${path(r)}.bin`)
        check(stat && stat.size === r.size && stat.sha === r.sha)
        parts.push(part)
      }
      const bytes = await serialize(p, parts),
        id = await hash(bytes)
      await snapshot(id, bytes)
      await db.create(keyFor(id), bytes, id)
      return id
    },
  }
}
const plan = (p: Plan) => ({
  version: p.version,
  digest: p.digest,
  updated: p.updated,
  order: p.order,
  items: p.items,
})
const serialize = (p: Plan, parts: Part[]) =>
  pack('SNAP', { ...plan(p), refs: parts.map(refOf) }, join(parts.map(encodeIndex)))
export function reader(s: SnapshotReader): SnapshotReader {
  return { open: s.open, resolve: s.resolve, readRow: s.readRow }
}
