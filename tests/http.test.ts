import { beforeAll, expect, expectTypeOf, test } from 'vitest'
import { enc, json, parse } from '../packages/core/layout.ts'
import { memory } from '../packages/core/memory.ts'
import { parseJson, sentence, validated } from '../packages/core/schema.ts'
import { reader, type SnapshotReader, store } from '../packages/core/store.ts'
import { gbk } from '../packages/http/gbk.ts'
import { createApp, query } from '../packages/http/index.ts'
import { sync } from '../packages/sync/index.ts'
import snapshots from './fixtures/responses.json' with { type: 'json' }
import { fixture } from './fixtures.ts'

const app = createApp()
const s = store(memory().db)
const request = (p: string, init?: RequestInit) =>
  app.request(p, init, { reader: reader(s), clock: () => 123 })
beforeAll(async () => {
  await s.commit(await s.readHead(), { kind: 'init' })
  await sync(s, fixture())
})
test('JSON stays unknown until the sentence schema checks it', () => {
  const body = snapshots['/?c=k'].body
  const raw = parseJson(body)
  expectTypeOf(raw).toBeUnknown()
  expectTypeOf(parse(enc.encode(body))).toBeUnknown()
  const row = validated(sentence, raw)
  expectTypeOf(row.hitokoto).toEqualTypeOf<string>()
  expectTypeOf(row.from_who).toEqualTypeOf<string | null>()
  expectTypeOf(query(new URLSearchParams()).encode).toEqualTypeOf<'json' | 'text' | 'js'>()
})
test.each(Object.entries(snapshots))('Rust snapshot %s', async (p, expected) => {
  const res = await request(p)
  expect(res.status).toBe(expected.status)
  expect(res.headers.get('Content-Type')).toBe(expected.type)
  expect(res.headers.get('Cross-Origin-Resource-Policy')).toBe('cross-origin')
  expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff')
  if (p === '/status') {
    expect(await res.json()).toMatchObject({
      server_status: { hitokoto: snapshots['/status'].body.server_status.hitokoto },
      requests: null,
    })
  } else if (typeof expected.body === 'string') {
    const bytes = new Uint8Array(await res.arrayBuffer())
    expect(bytes).toEqual(
      expected.type.includes('gbk') ? gbk(expected.body) : new TextEncoder().encode(expected.body),
    )
  } else
    expect(await res.json()).toEqual({
      ...expected.body,
      ...('ts' in expected.body ? { ts: 123 } : {}),
    })
})
test.each([
  '',
  '&encode=text',
  '&encode=js',
  '&callback=cb&charset=gbk',
  '&encode=text&callback=cb&charset=gbk',
])('reject malformed rows before rendering %s', async (params) => {
  const valid = validated(sentence, parseJson(snapshots['/?c=k'].body))
  for (const bytes of [
    enc.encode('{'),
    new Uint8Array([0xff]),
    json(null),
    json([]),
    json(false),
    json('text'),
    json({}),
    json({ ...valid, hitokoto: undefined }),
    json({ ...valid, hitokoto: null }),
    json({ ...valid, hitokoto: 42 }),
    json({ ...valid, hitokoto: {} }),
    json({ ...valid, type: 'a' }),
    json({ ...valid, id: '4850' }),
  ]) {
    const data: SnapshotReader = { ...reader(s), readRow: async () => bytes }
    const res = await app.request(`/?c=k${params}`, {}, { reader: data, clock: () => 123 })
    expect(res.status).toBe(503)
    expect(res.headers.get('Content-Type')).toBe('application/json; charset=utf-8')
    expect(res.headers.get('Retry-After')).toBe('60')
    expect(await res.json()).toEqual({
      status: 503,
      message: 'Service Unavailable',
      data: [],
      ts: 123,
    })
  }
})
test('invalid payload retries the previous snapshot just once', async () => {
  const db = store(memory().db)
  await db.commit(await db.readHead(), { kind: 'init' })
  await sync(db, fixture())
  await sync(db, fixture('v1.0.1'))
  for (const both of [false, true]) {
    const seen: string[] = []
    const data: SnapshotReader = {
      ...reader(db),
      async readRow(view, at) {
        seen.push(view.version)
        return both || view.version === '1.0.1401' ? json(null) : db.readRow(view, at)
      },
    }
    const res = await app.request('/?c=k&encode=text', {}, { reader: data })
    expect(seen).toEqual(['1.0.1401', '1.0.1400'])
    expect(res.status).toBe(both ? 503 : 200)
    if (!both) expect(await res.text()).toBe(snapshots['/?c=k&encode=text'].body)
  }
})
test('charset, falsy keys, callback, lengths and scalar GBK', async () => {
  for (const v of ['', '0', 'null', 'undefined', 'false']) {
    expect((await request(`/?c=${v}&callback=${v}`)).headers.get('content-type')).toContain(
      'application/json',
    )
  }
  for (const path of ['/', '/ping', '/status']) {
    for (const v of ['%2B0', '-0', '00', 'true', '1', 'gbk&charset=0'])
      expect((await request(`${path}?charset=${v}`)).status).toBe(500)
  }
  expect((await request('/ready?charset=true')).status).toBe(200)
  expect((await request('/?callback=evil()&charset=gbk')).status).toBe(400)
  expect((await request('/?callback=f&callback=f')).status).toBe(400)
  expect((await request(`/?callback=${'a'.repeat(128)}`)).status).toBe(200)
  expect((await request(`/?callback=${'a'.repeat(129)}`)).status).toBe(400)
  expect([...gbk('a🐱猫🐱b')]).toEqual([97, 63, 195, 168, 63, 98])
  expect(query(new URLSearchParams('select=&min_length=0x10px&max_length=1001'))).toMatchObject({
    select: '',
    min: 16,
    max: 30,
  })
  expect(query(new URLSearchParams('select=x&select=y&c=a&c=a&c=k'))).toMatchObject({
    select: 'x,y',
    keys: ['a', 'a', 'k'],
  })
})
test('methods, preflight and service unavailable', async () => {
  const plain = await request('/', { method: 'OPTIONS' })
  expect(plain.status).toBe(200)
  expect(plain.headers.get('Access-Control-Allow-Methods')).toBeNull()
  const preflight = await request('/', {
    method: 'OPTIONS',
    headers: { 'Access-Control-Request-Method': 'GET' },
  })
  expect(preflight.status).toBe(204)
  expect(await (await request('/', { method: 'HEAD' })).text()).toBe('')
  const empty = { reader: reader(store(memory().db)) }
  expect((await app.request('/?callback=cb', {}, empty)).status).toBe(503)
  expect((await app.request('/status', {}, empty)).status).toBe(200)
  expect((await app.request('/ping', {}, empty)).status).toBe(200)
})
