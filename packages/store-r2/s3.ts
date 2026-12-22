import { AwsClient } from 'aws4fetch'
import { type Bytes, check, hash } from '../core/layout.ts'
import type { Backend } from '../core/store.ts'

type Options = {
  account: string
  bucket: string
  prefix: string
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

// Only the CLI imports this module. Keep the endpoint fixed and never follow
// redirects with signed requests. Preserve HTTP ETag quotes for If-Match.
export function s3(
  options: Options,
  send: (req: Request) => Promise<Response> = fetch,
  pause = sleep,
): Backend {
  const { account, bucket, prefix, accessKeyId, secretAccessKey, sessionToken } = options
  check(/^[a-f0-9]{32}$/.test(account), 'invalid R2_ACCOUNT_ID')
  check(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket), 'invalid R2_BUCKET')
  check(/^(?:[a-zA-Z0-9_-]+\/)+$/.test(prefix), 'R2_PREFIX must end in /')
  check(accessKeyId && secretAccessKey, 'missing R2 S3 credentials')
  const client = new AwsClient({
    service: 's3',
    region: 'auto',
    accessKeyId,
    secretAccessKey,
    sessionToken,
    retries: 0,
  })
  const root = `https://${account}.r2.cloudflarestorage.com/${bucket}/${prefix}`
  let headWrite = 0
  async function request(key: string, headers: Record<string, string>, body?: Bytes) {
    check(/^[a-z0-9_./-]+$/.test(key) && !key.includes('..'), 'invalid object key')
    if (body) headers['x-amz-content-sha256'] = await hash(body)
    for (let attempt = 0; ; attempt++) {
      if (key === 'head' && body) {
        const delay = headWrite + 1100 - Date.now()
        if (delay > 0) await pause(delay)
        headWrite = Date.now()
      }
      let response: Response
      try {
        const signed = await client.sign(root + key, {
          method: body ? 'PUT' : 'GET',
          headers,
          body,
          redirect: 'error',
          signal: AbortSignal.timeout(30000),
          aws: { allHeaders: true },
        })
        response = await send(signed)
      } catch {
        // Each retry carries the same precondition. A lost success is observed
        // as a conflict, and the state machine rereads the winner.
        if (attempt >= 3) throw Error('R2 transport failure')
        await pause(1100 * 2 ** attempt + Math.random() * 200)
        continue
      }
      if (response.status !== 429 && response.status < 500) return response
      await response.body?.cancel()
      if (attempt >= 3) throw Error(`R2 retry limit: ${response.status}`)
      const retry = response.headers.get('retry-after')?.trim() ?? ''
      const seconds = /^\d+$/.test(retry) ? Math.min(Number(retry), 60) : 0
      const delay = Math.max(1100 * 2 ** attempt, seconds * 1000)
      await pause(Math.min(60000, delay + Math.random() * 200))
    }
  }
  async function put(key: string, bytes: Bytes, token: string | null) {
    const r = await request(
      key,
      token === null ? { 'if-none-match': '*' } : { 'if-match': token },
      bytes,
    )
    await r.body?.cancel()
    if (r.status === 412) return false
    check(r.ok, `R2 PUT ${r.status}`)
    return true
  }
  async function read(key: string, headers: Record<string, string> = {}) {
    const r = await request(key, headers)
    if (r.status === 404) {
      await r.body?.cancel()
      return null
    }
    if (r.status !== (headers.range ? 206 : 200)) {
      await r.body?.cancel()
      throw Error(`R2 GET ${r.status}`)
    }
    return { bytes: new Uint8Array(await r.arrayBuffer()), etag: r.headers.get('etag') }
  }
  const backend: Backend = {
    async head() {
      const result = await read('head')
      if (!result) return null
      check(result.etag && /^"[^"]+"$/.test(result.etag), 'R2 returned no strong ETag')
      return { bytes: result.bytes, token: result.etag }
    },
    swap: (token, bytes) => put('head', bytes, token),
    async read(key, b) {
      const r = await read(key, b ? { range: `bytes=${b.offset}-${b.offset + b.size - 1}` } : {})
      return r?.bytes ?? null
    },
    async stat(key) {
      // R2 S3 has no FULL_OBJECT SHA-256 guarantee. Do not trust metadata or ETags.
      const r = await read(key)
      return r ? { size: r.bytes.length, sha: await hash(r.bytes) } : null
    },
    async create(key, b, sha) {
      check((await hash(b)) === sha, 'unexpected object bytes')
      await put(key, b, null)
      const existing = await backend.stat(key)
      check(existing?.size === b.length && existing.sha === sha, 'immutable write conflict')
    },
  }
  return backend
}
