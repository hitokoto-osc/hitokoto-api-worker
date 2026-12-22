import type { D1Database } from '@cloudflare/workers-types'
import { type Bytes, check, hash, join, json, parse } from '../core/layout.ts'
import { offsets as offsetList, validated } from '../core/schema.ts'
import type { Backend } from '../core/store.ts'
export const schema =
  'CREATE TABLE IF NOT EXISTS objects (k TEXT PRIMARY KEY, tag TEXT NOT NULL, size INTEGER NOT NULL, data BLOB NOT NULL)'
export function d1(db: D1Database, prefix = 'v1/'): Backend {
  const q = (sql: string, ...args: unknown[]) => db.prepare(sql).bind(...args)
  const head = `${prefix}head`
  async function read(key: string) {
    const b = await q('SELECT data FROM objects WHERE k=?', prefix + key).first<
      ArrayBuffer | number[]
    >('data')
    return b ? new Uint8Array(b) : null
  }
  async function create(key: string, b: Bytes, tag: string, size = b.length) {
    const result = await q(
      'INSERT OR IGNORE INTO objects VALUES(?,?,?,?)',
      prefix + key,
      tag,
      size,
      b,
    ).run()
    if (!result.meta.changes) {
      const value = await q('SELECT tag,size FROM objects WHERE k=?', prefix + key).first<{
        tag: string
        size: number
      }>()
      check(value?.tag === tag && value.size === size, 'D1 collision')
    }
  }
  return {
    async head() {
      const h = await q('SELECT tag,data FROM objects WHERE k=?', head).first<{
        tag: string
        data: ArrayBuffer | number[]
      }>()
      return h ? { bytes: new Uint8Array(h.data), token: h.tag } : null
    },
    async swap(token, b, rev) {
      const res =
        token === null
          ? await q('INSERT OR IGNORE INTO objects VALUES(?,?,?,?)', head, rev, b.length, b).run()
          : await q(
              'UPDATE objects SET tag=?,size=?,data=? WHERE k=? AND tag=?',
              rev,
              b.length,
              b,
              head,
              token,
            ).run()
      return res.meta.changes === 1
    },
    async stat(key) {
      const meta = await q('SELECT tag,size FROM objects WHERE k=?', prefix + key).first<{
        tag: string
        size: number
      }>()
      return meta ? { sha: meta.tag, size: meta.size } : null
    },
    async create(key, b, sha, blocks) {
      if (!blocks && !key.startsWith('raw/')) return create(key, b, sha)
      const offsets =
        blocks?.map((x) => x.offset) ??
        Array.from({ length: Math.ceil(b.length / 65536) }, (_, i) => i * 65536)
      for (const [i, offset] of offsets.entries()) {
        const chunk = b.slice(offset, offsets[i + 1])
        await create(`${key}/${offset}`, chunk, await hash(chunk))
      }
      await create(key, json(offsets), sha, b.length)
    },
    async read(key, range) {
      if (range) return read(`${key}/${range.offset}`)
      const b = await read(key)
      if (!b || (!key.endsWith('.bin') && !key.startsWith('raw/'))) return b
      const chunks = []
      let expected = 0
      for (const offset of validated(offsetList, parse(b))) {
        check(offset === expected, 'invalid chunk offset')
        const chunk = await read(`${key}/${offset}`)
        check(chunk && chunk.length > 0)
        expected += chunk.length
        chunks.push(chunk)
      }
      return join(chunks)
    },
  }
}
