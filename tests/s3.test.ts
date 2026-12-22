import type { R2Bucket } from '@cloudflare/workers-types'
import { expect, test, vi } from 'vitest'
import { type Bytes, hash, json, parse, pick } from '../packages/core/layout.ts'
import { sentence, validated } from '../packages/core/schema.ts'
import { store } from '../packages/core/store.ts'
import { r2 } from '../packages/store-r2/index.ts'
import { s3 } from '../packages/store-r2/s3.ts'
import { sync } from '../packages/sync/index.ts'
import { fixture } from './fixtures.ts'

const options = {
  account: 'a'.repeat(32),
  bucket: 'test-bucket',
  prefix: 'test/v1/',
  accessKeyId: crypto.randomUUID(),
  secretAccessKey: crypto.randomUUID(),
}
function fake() {
  const data = new Map<string, { bytes: Bytes; etag: string }>()
  const wait = vi.fn(async (_ms: number) => {})
  const transport = async (req: Request) => {
    const key = new URL(req.url).pathname.slice('/test-bucket/'.length)
    const entry = data.get(key)
    expect(req.redirect).toBe('error')
    expect(req.headers.has('authorization')).toBe(true)
    if (req.method === 'PUT') {
      if (
        entry
          ? req.headers.get('if-match') !== entry.etag
          : req.headers.get('if-none-match') !== '*'
      )
        return new Response(null, { status: 412 })
      const bytes = new Uint8Array(await req.arrayBuffer())
      expect(req.headers.get('x-amz-content-sha256')).toBe(await hash(bytes))
      data.set(key, { bytes, etag: `"${crypto.randomUUID()}"` })
      return new Response(null)
    }
    if (!entry) return new Response(null, { status: 404 })
    const range = req.headers.get('range')
    if (range) {
      const [start, end] = range.slice(6).split('-').map(Number)
      return new Response(entry.bytes.slice(start, end + 1), { status: 206 })
    }
    return new Response(entry.bytes, { headers: { etag: entry.etag } })
  }
  return { db: s3(options, transport, wait), transport, data, wait }
}
test('conditional head creates, lost updates, immutability and Range', async () => {
  const { db, wait } = fake()
  const body = json([1, 2, 3])
  expect(await db.swap(null, body, '1')).toBe(true)
  expect(await db.swap(null, body, '2')).toBe(false)
  const token = (await db.head())?.token ?? null
  expect(await db.swap(token, body, '3')).toBe(true)
  expect(await db.swap(token, body, '4')).toBe(false)
  expect(wait).toHaveBeenCalled()
  const sha = await hash(body)
  await db.create('object', body, sha)
  await db.create('object', body, sha)
  const changed = json('changed')
  await expect(db.create('object', changed, await hash(changed))).rejects.toThrow('immutable')
  expect(await db.read('object', { offset: 2, size: 2, first: 0, sha })).toEqual(body.slice(2, 4))
})
test.each(['60', '61', '2147483647', '9'.repeat(512)])(
  'Retry-After %s stays within the timer cap',
  async (retry) => {
    const wait = vi.fn(async (_ms: number) => {})
    const db = s3(
      options,
      async () => new Response(null, { status: 429, headers: { 'retry-after': retry } }),
      wait,
    )
    await expect(db.head()).rejects.toThrow('R2 retry limit')
    expect(wait.mock.calls).toEqual([[60000], [60000], [60000]])
  },
)
test('malformed Retry-After uses the local exponential delay', async () => {
  const wait = vi.fn(async (_ms: number) => {})
  const db = s3(
    options,
    async () => new Response(null, { status: 503, headers: { 'retry-after': '1e8' } }),
    wait,
  )
  await expect(db.head()).rejects.toThrow('R2 retry limit')
  for (const [i, [ms]] of wait.mock.calls.entries()) {
    expect(ms).toBeGreaterThanOrEqual(1100 * 2 ** i)
    expect(ms).toBeLessThan(1100 * 2 ** i + 200)
  }
})
test('a lost successful PUT cannot overwrite a newer head when retried', async () => {
  const { transport, wait } = fake()
  let attempt = 0
  const db = s3(
    options,
    async (req) => {
      if (req.method === 'PUT') {
        if (++attempt === 1)
          return new Response(null, { status: 429, headers: { 'retry-after': '2' } })
        if (attempt === 2) {
          await transport(req)
          throw Error('connection closed')
        }
      }
      return transport(req)
    },
    wait,
  )
  const value = json('ok')
  expect(await db.swap(null, value, '1')).toBe(false)
  expect((await db.head())?.bytes).toEqual(value)
  expect(wait.mock.calls.some(([ms]) => ms >= 2000)).toBe(true)
})
test('S3-published parts without native SHA metadata remain usable by Workers', async () => {
  const { db, data } = fake()
  const writer = store(db)
  await writer.commit(await writer.readHead(), { kind: 'init' })
  await sync(writer, fixture('v1.0.1'))
  const bucket = {
    async head(key: string) {
      const entry = data.get(key)
      return entry ? { size: entry.bytes.length, checksums: {} } : null
    },
    async get(key: string, opt?: { range?: { offset: number; length: number } }) {
      const entry = data.get(key)
      if (!entry) return null
      const { bytes, etag } = entry
      const r = opt?.range
      return {
        etag: etag.slice(1, -1),
        arrayBuffer: async () =>
          r ? bytes.slice(r.offset, r.offset + r.length).buffer : bytes.buffer,
      }
    },
  } as unknown as R2Bucket
  const s = store(r2(bucket, options.prefix))
  const active = (await s.open())?.active
  if (!active) throw Error()
  const r = pick(active, { keys: ['k'], min: 0, max: 30 })
  if (!r) throw Error()
  expect(validated(sentence, parse(await s.readRow(active, r))).id).toBe(4850)
  expect((await s.probePart(active.items[0]))?.key).toBe('a')
})
test('unsigned or ambiguous targets and untrusted endpoint fragments fail closed', () => {
  for (const patch of [
    { bucket: 'a.example.net' },
    { account: 'x@y' },
    { prefix: '../' },
    { prefix: '' },
    { accessKeyId: '' },
  ])
    expect(() => s3({ ...options, ...patch })).toThrow()
})
