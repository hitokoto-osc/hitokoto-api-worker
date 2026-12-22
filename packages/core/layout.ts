export type Bytes = Uint8Array<ArrayBuffer>
export const enc = new TextEncoder()
export const dec = new TextDecoder('utf-8', { fatal: true })
export const json = (data: unknown) => enc.encode(JSON.stringify(data))
export const parse = (b: Bytes) => JSON.parse(dec.decode(b))
export function check(ok: unknown, reason = 'invalid data'): asserts ok {
  if (!ok) throw new Error(reason)
}
export function join(parts: Bytes[]) {
  const out = new Uint8Array(parts.reduce((n, b) => n + b.length, 0))
  let pos = 0
  for (const part of parts) {
    out.set(part, pos)
    pos += part.length
  }
  return out
}
const lut = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'))
export const hex = (b: Bytes) => {
  const native = (b as Bytes & { toHex?: () => string }).toHex
  if (native) return native.call(b)
  let s = ''
  for (let i = 0; i < b.length; i++) s += lut[b[i]]
  return s
}
export async function hash(b: Bytes) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', b)))
}
export function unhex(s: string) {
  check(/^[0-9a-f]{64}$/.test(s))
  return Uint8Array.from({ length: 32 }, (_, i) => Number.parseInt(s.slice(2 * i, 2 * i + 2), 16))
}
const view = (b: Bytes) => new DataView(b.buffer, b.byteOffset, b.byteLength)
export const get = (b: Bytes, i: number) => view(b).getUint32(i, true)
function set(b: Bytes, i: number, n: number) {
  check(Number.isInteger(n) && n >= 0 && n <= 0xffffffff)
  view(b).setUint32(i, n, true)
}
export async function pack(tag: string, meta: unknown, body: Bytes) {
  const m = json(meta),
    hdr = new Uint8Array(16)
  hdr.set(enc.encode(tag))
  set(hdr, 4, 1)
  set(hdr, 8, m.length)
  set(hdr, 12, body.length)
  const content = join([hdr, m, body])
  return join([content, unhex(await hash(content))])
}
// An embedded SNAP is already covered by HEAD and its full snapshot ID.
// Standalone envelopes always check their own trailer.
function envelope(tag: string, b: Bytes) {
  const data = view(b)
  check(
    b.length >= 48 && dec.decode(b.subarray(0, 4)) === tag && data.getUint32(4, true) === 1,
    'format',
  )
  const n = data.getUint32(8, true),
    m = data.getUint32(12, true)
  check(n + m + 48 === b.length, 'size')
  return { meta: parse(b.subarray(16, 16 + n)), body: b.subarray(16 + n, -32) }
}
export function embeddedSnapshot(b: Bytes) {
  return envelope('SNAP', b)
}
export async function unpack(tag: string, b: Bytes) {
  check((await hash(b.subarray(0, -32))) === hex(b.subarray(-32)), 'checksum')
  return envelope(tag, b)
}
export type PartId = { key: string; source: string }
export type Ref = PartId & { sha: string; size: number; count: number; index: string }
export type Block = { first: number; offset: number; size: number; sha: string }
export type Index = { starts: number[]; blocks: Block[] }
export type Part = Ref & Index & { startAt?: (i: number) => number }
export type Plan = {
  version: string
  digest: string
  updated: number
  order: string[]
  items: PartId[]
}
export type Snapshot = Plan & { id: string; parts: Part[]; total: number }
export type Row = { id: number; length: number; hitokoto: string }
export const validKey = (s: string) => typeof s === 'string' && /^[a-z][a-z0-9_-]{0,15}$/.test(s)
export function path(id: PartId) {
  check(validKey(id.key) && /^[a-f0-9]{64}$/.test(id.source), 'part id')
  return `parts/1/${id.key}/${id.source}`
}
export async function build(id: PartId, rows: Row[]) {
  rows.sort((a, b) => a.length - b.length || a.id - b.id)
  const starts: number[] = [],
    blocks: Block[] = [],
    chunks: Bytes[] = []
  const limit = Math.min(rows.at(-1)?.length ?? 0, 1000)
  let cursor = 0
  for (let i = 0; i <= limit + 1; i++) {
    while (cursor < rows.length && rows[cursor].length < i) cursor++
    starts.push(cursor)
  }
  let first = 0,
    offset = 0,
    lines: Bytes[] = [],
    size = 8
  async function flush() {
    const header = new Uint8Array(8 + 4 * lines.length)
    set(header, 0, lines.length)
    let pos = 0
    for (let i = 0; i < lines.length; i++) {
      pos += lines[i].length
      set(header, 8 + i * 4, pos)
    }
    const chunk = join([header, ...lines])
    chunks.push(chunk)
    blocks.push({ first, offset, size, sha: await hash(chunk) })
    first += lines.length
    offset += size
    lines = []
    size = 8
  }
  const scratch = new Uint8Array(65536)
  let used = 0
  for (const row of rows) {
    const text = JSON.stringify(row)
    let result = enc.encodeInto(text, scratch.subarray(used))
    if (result.read !== text.length || size + 4 + result.written > 65536) {
      check(lines.length > 0, 'oversize row')
      // flush copies the completed lines before scratch is reused.
      await flush()
      used = 0
      result = enc.encodeInto(text, scratch)
    }
    check(result.read === text.length && result.written <= 65524, 'oversize row')
    const line = scratch.subarray(used, used + result.written)
    used += result.written
    lines.push(line)
    size += 4 + line.length
  }
  if (lines.length) await flush()
  const body = join(chunks)
  const meta = {
    key: id.key,
    source: id.source,
    sha: await hash(body),
    size: body.length,
    count: rows.length,
  }
  const bytes = encodeIndex({ starts, blocks })
  const idx = await pack('PART', meta, bytes)
  return { body, idx, ref: { ...meta, index: await hash(idx) }, blocks }
}
export function encodeIndex(p: Index) {
  const b = new Uint8Array(8 + p.starts.length * 4 + p.blocks.length * 44)
  set(b, 0, p.starts.length)
  set(b, 4, p.blocks.length)
  let pos = 8
  for (const x of p.starts) {
    set(b, pos, x)
    pos += 4
  }
  for (const block of p.blocks) {
    set(b, pos, block.first)
    set(b, pos + 4, block.offset)
    set(b, pos + 8, block.size)
    b.set(unhex(block.sha), pos + 12)
    pos += 44
  }
  return b
}
// On a cold read only the window endpoints are needed to assign tickets.
// Materialize the validated table and block descriptors for the winning class.
export function lazyIndex(b: Bytes, ref: Ref): Part {
  const data = view(b),
    n = data.getUint32(0, true),
    m = data.getUint32(4, true)
  check(n >= 2 && n <= 1002 && b.length === 8 + 4 * n + 44 * m, 'index size')
  let loaded: Part | undefined
  const load = () => {
    loaded ??= decodeIndex(b, ref)
    return loaded
  }
  return {
    ...ref,
    startAt(i: number) {
      const offset = data.getUint32(8 + 4 * Math.min(i, n - 1), true)
      check(offset <= ref.count, 'invalid window')
      return offset
    },
    get starts() {
      return load().starts
    },
    get blocks() {
      return load().blocks
    },
  }
}
export function decodeIndex(b: Bytes, ref: Ref): Part {
  path(ref)
  const n = get(b, 0),
    m = get(b, 4)
  check(n >= 2 && n <= 1002 && b.length === 8 + 4 * n + 44 * m, 'index size')
  const data = view(b)
  const starts = new Array<number>(n)
  for (let i = 0; i < n; i++) starts[i] = data.getUint32(8 + i * 4, true)
  check(
    starts[0] === 0 && starts.every((x, i) => x <= ref.count && (!i || x >= starts[i - 1])),
    'offsets',
  )
  let offset = 0,
    previous = -1
  const blocks = Array.from({ length: m }, (_, i) => {
    const pos = 8 + n * 4 + 44 * i
    const first = data.getUint32(pos, true),
      size = data.getUint32(pos + 8, true)
    check(
      data.getUint32(pos + 4, true) === offset &&
        size > 12 &&
        size <= 65536 &&
        first > previous &&
        first < ref.count &&
        (!i ? first === 0 : true),
      'blocks',
    )
    const item = { first, offset, size, sha: hex(b.subarray(pos + 12, pos + 44)) }
    offset += size
    previous = first
    return item
  })
  check(offset === ref.size && Boolean(m) === Boolean(ref.count))
  return { ...ref, starts, blocks }
}
export function locate(p: Part, row: number) {
  check(Number.isInteger(row) && row >= 0 && row < p.count)
  let lo = 0,
    hi = p.blocks.length
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1
    if (p.blocks[mid].first <= row) lo = mid
    else hi = mid
  }
  return lo
}
export function slice(b: Bytes, row: number, n: number) {
  const start = 8 + 4 * n
  check(get(b, 0) === n && get(b, 4) === 0 && start + get(b, start - 4) === b.length)
  const a = get(b, 4 + 4 * row),
    z = get(b, 8 + 4 * row)
  check(a < z && start + z <= b.length)
  return b.slice(start + a, start + z)
}
export function draw(n: number) {
  check(n > 0 && n <= 0xffffffff)
  const limit = 0x100000000 - (0x100000000 % n)
  const word = new Uint32Array(1)
  do {
    crypto.getRandomValues(word)
  } while (word[0] >= limit)
  return word[0] % n
}
export type Query = { keys: string[]; min: number; max: number }
export type RowRef = { id: string; key: string; row: number }
export function pick(s: Snapshot, q: Query, random = draw): RowRef | null {
  if (
    !Number.isInteger(q.min) ||
    !Number.isInteger(q.max) ||
    q.min < 0 ||
    q.max > 1000 ||
    q.min > q.max
  )
    return null
  const map = new Map(s.parts.map((p) => [p.key, p]))
  const tickets = []
  for (const key of q.keys.length ? q.keys : s.parts.map((p) => p.key)) {
    const part = map.get(key)
    if (!part) continue
    const at = part.startAt ?? ((i: number) => part.starts[i] ?? part.starts.at(-1) ?? 0)
    const start = at(q.min),
      end = at(q.max + 1)
    check(start <= end, 'invalid window')
    if (end > start) tickets.push({ key, start, n: end - start })
  }
  if (!tickets.length) return null
  const t = tickets[random(tickets.length)]
  return { id: s.id, key: t.key, row: t.start + random(t.n) }
}
