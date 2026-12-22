import type { D1Database, R2Bucket } from '@cloudflare/workers-types'
import { expect, test } from 'vitest'
import worker from '../apps/worker/index.ts'
import { memory } from '../packages/core/memory.ts'
import { store } from '../packages/core/store.ts'
import { d1 } from '../packages/store-d1/index.ts'
import { sync } from '../packages/sync/index.ts'
import { fixture } from './fixtures.ts'

test.each(['numbers', 'arrayBuffer'])(
  'D1 supports %s BLOBs and does not borrow an R2 view with the same prefix',
  async (format) => {
    const { db } = memory(),
      s = store(db)
    await s.commit(await s.readHead(), { kind: 'init' })
    await sync(s, fixture())
    const h = await db.head()
    if (!h) throw Error()
    const PREFIX = `test-${format}/`
    const BUCKET = {
      get: async () => ({ etag: h.token, arrayBuffer: async () => h.bytes.buffer }),
    } as unknown as R2Bucket
    const ready = () => new Request('https://example.org/ready')
    expect((await worker.fetch(ready(), { BUCKET, PREFIX })).status).toBe(200)
    let blob: number[] | ArrayBuffer | null = null
    const DB = {
      prepare: () => ({
        bind: () => ({
          first: async (column?: string) => (column ? blob : blob && { data: blob, tag: h.token }),
        }),
      }),
    } as unknown as D1Database
    expect((await worker.fetch(ready(), { BUCKET, PREFIX, DB })).status).toBe(503)
    blob = format === 'numbers' ? [...h.bytes] : h.bytes.buffer
    expect((await worker.fetch(ready(), { BUCKET, PREFIX, DB })).status).toBe(200)
    expect(await d1(DB).read('sample')).toEqual(h.bytes)
  },
)
test('snapshot reuse verifies embedded bytes before trusting the previous decoded index', async () => {
  const { db } = memory(),
    s = store(db)
  await s.commit(await s.readHead(), { kind: 'init' })
  await sync(s, fixture())
  const active = (await s.open())?.active
  expect(active).toBeDefined()
  expect((await s.readHead()).head?.active).toBe(active)
  const h = await db.head()
  if (!h) throw Error()
  const { pack, unpack } = await import('../packages/core/layout.ts')
  const { meta, body } = await unpack('HEAD', h.bytes)
  body[body.length - 1] ^= 1
  const corrupt = await pack('HEAD', meta, body)
  db.head = async () => ({ token: h.token, bytes: corrupt })
  await expect(s.readHead()).rejects.toThrow('snapshot id')
})
