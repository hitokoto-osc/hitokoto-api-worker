import { readFileSync } from 'node:fs'
import { beforeAll, expect, test } from 'vitest'
import { memory } from '../packages/core/memory.ts'
import { reader, store } from '../packages/core/store.ts'
import { gbk } from '../packages/http/gbk.ts'
import { createApp, query } from '../packages/http/index.ts'
import { sync } from '../packages/sync/index.ts'
import { fixture } from './fixtures.ts'

const app = createApp()
const s = store(memory().db)
const request = (p: string, init?: RequestInit) =>
  app.request(p, init, { reader: reader(s), clock: () => 123 })
beforeAll(async () => {
  await s.commit(await s.readHead(), { kind: 'init' })
  await sync(s, fixture())
})
const snapshots = JSON.parse(readFileSync('tests/fixtures/responses.json', 'utf8'))
test.each(Object.keys(snapshots))('Rust snapshot %s', async (p) => {
  const expected = snapshots[p]
  const res = await request(p)
  expect(res.status).toBe(expected.status)
  expect(res.headers.get('Content-Type')).toBe(expected.type)
  expect(res.headers.get('Cross-Origin-Resource-Policy')).toBe('cross-origin')
  expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff')
  if (p === '/status') {
    const value = await res.json()
    expect(value.server_status.hitokoto).toMatchObject(expected.body.server_status.hitokoto)
    expect(value.requests).toBeNull()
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
