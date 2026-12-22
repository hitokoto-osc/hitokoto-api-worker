import { expect, test } from 'vitest'
import { build, dec, hash, json, pack, parse, path, pick, unpack } from '../packages/core/layout.ts'
import { memory } from '../packages/core/memory.ts'
import {
  bundle,
  control,
  offsets,
  sentence,
  sentenceList,
  validated,
} from '../packages/core/schema.ts'
import { reader, store } from '../packages/core/store.ts'
import { createApp } from '../packages/http/index.ts'
import { rows, step, sync } from '../packages/sync/index.ts'
import { fixture } from './fixtures.ts'

async function init() {
  const { db, objects } = memory(),
    s = store(db)
  await s.commit(await s.readHead(), { kind: 'init' })
  return { s, objects, db }
}
test('quarantine without a version survives decoding and later publication', async () => {
  const { db } = await init()
  const h = await db.head()
  if (!h) throw Error()
  const { meta, body } = await unpack('HEAD', h.bytes)
  const entry = { digest: 'a'.repeat(64), reason: 'unknown version', at: 1 }
  const legacy = await pack('HEAD', { ...validated(control, meta), quarantined: [entry] }, body)
  expect(await db.swap(h.token, legacy, 'legacy')).toBe(true)
  const s = store(db)
  expect((await s.readHead()).head?.quarantined).toEqual([{ ...entry, version: null }])
  await sync(s, fixture())
  expect((await store(db).readHead()).head?.quarantined).toEqual([{ ...entry, version: null }])
})
test('a valid checksum does not make null or incomplete HEAD metadata usable', async () => {
  for (const meta of [null, {}, { activeId: null, generation: '0' }]) {
    const bytes = await pack('HEAD', meta, new Uint8Array())
    const { db } = memory()
    expect(await db.swap(null, bytes, 'bad')).toBe(true)
    await expect(store(db).open()).rejects.toThrow('invalid JSON structure')
  }
})
test('D1 offsets must be unsigned integers without coercion', () => {
  expect(validated(offsets, parse(json([0, 65536])))).toEqual([0, 65536])
  for (const input of [null, '0', [null], ['0'], [-1], [0.5], [2 ** 32]]) {
    expect(() => validated(offsets, parse(json(input)))).toThrow('invalid JSON structure')
  }
})
test('rejects a null manifest without activating it', async () => {
  const { s } = await init()
  await expect(step(s, async () => json(null))).rejects.toThrow('invalid manifest')
  expect((await s.readHead()).head).toMatchObject({
    active: null,
    pending: null,
    quarantined: [{ version: null }],
  })
})
test('competing sync, immutable old reads, rollback floor and late commit', async () => {
  const { s, objects } = await init()
  const src = fixture()
  expect((await Promise.all([step(s, src), step(s, src)])).sort()).toEqual(['applied', 'conflict'])
  await sync(s, src)
  const old = (await s.open())?.active
  if (!old) throw Error()
  expect(old.total).toBe(46)
  const seq: number[] = []
  const r = pick(old, { keys: ['a', 'b'], min: 35, max: 40 }, (n) => {
    seq.push(n)
    return 0
  })
  expect(seq).toEqual([1, 1])
  expect(r?.key).toBe('a')
  expect(pick(old, { keys: ['a', 'a', 'k'], min: 0, max: 30 }, (n) => n - 1)?.key).toBe('k')
  const before = objects.size
  const next = fixture('v1.0.1')
  await sync(s, next)
  expect(objects.size - before).toBe(3)
  const v = (await s.open())?.active
  expect(v?.total).toBe(43)
  if (!r) throw Error()
  expect(validated(sentence, parse(await s.readRow(old, r))).length).toBe(38)
  const base = await s.readHead()
  expect(await s.commit(base, { kind: 'rollback', target: old.id })).toBe('applied')
  expect(await s.commit(base, { kind: 'observe' })).toBe('conflict')
  expect((await s.open())?.previous).toBe(null)
  await s.commit(await s.readHead(), { kind: 'resume' })
  expect(await step(s, next)).toBe('idle')
  expect((await s.open())?.active?.id).toBe(old.id)
})
test('corrupt active block falls back to previous with no false 400', async () => {
  const { s, objects } = await init()
  await sync(s, fixture())
  const src = fixture('v1.0.1')
  const original = await src('sentences/k.json')
  const data = json([{ ...validated(sentenceList, parse(original))[0], length: 500 }])
  const m = validated(bundle, parse(await src('version.json')))
  const entry = m.sentences.find((x) => x.key === 'k')
  if (!entry) throw Error()
  Object.assign(entry, {
    size: data.length,
    sha256: Buffer.from(await hash(data), 'hex').toString('base64'),
  })
  await sync(s, async (f) =>
    f === 'version.json' ? json(m) : f === 'sentences/k.json' ? data : src(f),
  )
  const key = `${path(
    (await s.open())?.active?.parts.find((x) => x.key === 'k') as { key: string; source: string },
  )}.bin`
  objects.delete(key)
  const app = createApp()
  const get = (q: string) => app.request(`/?c=k&${q}`, {}, { reader: reader(s) })
  expect((await get('max_length=600')).status).toBe(200)
  expect((await app.request('/ready', {}, { reader: reader(s) })).status).toBe(503)
  expect((await get('min_length=499&max_length=501')).status).toBe(503)
  expect((await get('')).status).toBe(400)
})
test.each([
  'integrity-mismatch',
  'invalid-record-path',
  'size-mismatch',
  'truncated',
  'type-mismatch',
  'unsupported-protocol',
])('reject %s without publishing', async (name) => {
  const { s } = await init()
  await expect(sync(s, fixture(`bad/${name}`))).rejects.toThrow()
  expect((await s.open())?.active).toBe(null)
})
test('interrupted stage, duplicate writes, raw resume and index checksum', async () => {
  const { db, s, objects } = await init()
  const source = fixture()
  await step(s, source, true)
  await step(s, source, true)
  const id = (await s.readHead()).head?.pending?.items[0]
  if (!id) throw Error()
  const raw = await s.readRaw(id),
    part = await build(id, rows(id, raw))
  objects.set(`${path(id)}.bin`, part.body)
  expect(await s.probePart(id)).toBe(null)
  await Promise.all([s.stage(part), s.stage(part)])
  await sync(store(db), source)
  const b = part.idx.slice()
  b[22] ^= 1
  await expect(unpack('PART', b)).rejects.toThrow()
  expect(dec.decode(raw)).toContain('hitokoto')
})
