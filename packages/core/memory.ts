import { type Bytes, check, hash } from './layout.ts'
import type { Backend } from './store.ts'
export function memory() {
  let head: Awaited<ReturnType<Backend['head']>> = null
  const objects = new Map<string, Bytes>()
  const db: Backend = {
    async head() {
      return head
    },
    async swap(token, bytes, revision) {
      if ((head?.token ?? null) !== token) return false
      head = { bytes, token: revision }
      return true
    },
    async read(key, r) {
      const b = objects.get(key)
      return b ? (r ? b.slice(r.offset, r.offset + r.size) : b) : null
    },
    async stat(key) {
      const b = objects.get(key)
      return b ? { sha: await hash(b), size: b.length } : null
    },
    async create(key, b, sha) {
      if (!objects.has(key)) objects.set(key, b)
      check((await db.stat(key))?.sha === sha)
    },
  }
  return { db, objects }
}
