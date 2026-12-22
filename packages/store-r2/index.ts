import type { R2Bucket } from '@cloudflare/workers-types'
import { check, hash, hex, unhex } from '../core/layout.ts'
import type { Backend } from '../core/store.ts'
export function r2(bucket: R2Bucket, prefix = 'v1/'): Backend {
  const control = `${prefix}head`
  const db: Backend = {
    async head() {
      const o = await bucket.get(control)
      return o ? { bytes: new Uint8Array(await o.arrayBuffer()), token: o.etag } : null
    },
    async swap(token, bytes) {
      const onlyIf = token === null ? { etagDoesNotMatch: '*' } : { etagMatches: token }
      return !!(await bucket.put(control, bytes, { onlyIf }))
    },
    async read(key, b) {
      const o = await bucket.get(
        prefix + key,
        b ? { range: { offset: b.offset, length: b.size } } : {},
      )
      return o ? new Uint8Array(await o.arrayBuffer()) : null
    },
    async stat(key) {
      const meta = await bucket.head(prefix + key)
      if (!meta) return null
      const sha = meta.checksums.sha256
      if (!sha) {
        // S3 single-part uploads may not expose a binding SHA-256.
        const bytes = await db.read(key)
        check(bytes && bytes.length === meta.size, 'missing object')
        return { size: meta.size, sha: await hash(bytes) }
      }
      return { size: meta.size, sha: hex(new Uint8Array(sha)) }
    },
    async create(key, b, sha) {
      try {
        const result = await bucket.put(prefix + key, b, {
          onlyIf: { etagDoesNotMatch: '*' },
          sha256: unhex(sha).buffer,
        })
        if (
          result &&
          result.size === b.length &&
          result.checksums.sha256 &&
          hex(new Uint8Array(result.checksums.sha256)) === sha
        )
          return
      } catch (e) {
        if (!(await bucket.head(prefix + key))) throw e
      }
      const meta = await db.stat(key)
      check(meta?.sha === sha && meta.size === b.length, 'immutable write conflict')
    },
  }
  return db
}
