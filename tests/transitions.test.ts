import { createHash } from 'node:crypto'
import { expect, test, vi } from 'vitest'
import { json, parse, pick, type Snapshot } from '../packages/core/layout.ts'
import { memory } from '../packages/core/memory.ts'
import { bundle, validated } from '../packages/core/schema.ts'
import { store } from '../packages/core/store.ts'
import { type Source, step, sync } from '../packages/sync/index.ts'
import { fixture } from './fixtures.ts'

async function setup() {
  const { db } = memory(),
    s = store(db)
  await s.commit(await s.readHead(), { kind: 'init' })
  return { s, db }
}
const first = fixture(),
  second = fixture('v1.0.1')
test('an unversioned mirror can replace an interrupted pending candidate only after validation', async () => {
  const { s } = await setup()
  await step(s, first)
  await step(s, first)
  const before = (await s.readHead()).head?.pending
  expect(before?.refs).toHaveLength(1)
  const same = validated(bundle, parse(await first('version.json')))
  for (const v of ['1.0.1400', '1.0.1399']) {
    const src: Source = async () => json({ ...same, bundle_version: v, updated_at: 1 })
    await expect(step(s, src)).rejects.toThrow('drift')
  }
  await expect(
    step(s, async (file, tag) => (tag === '1.0.1401' ? first(file) : second(file))),
  ).rejects.toThrow('tag not ready')
  expect((await s.readHead()).head?.pending).toEqual(before)
  await step(s, second)
  expect((await s.readHead()).head?.pending).toMatchObject({ version: '1.0.1401', refs: [] })
  await sync(s, second)
  expect((await s.open())?.active?.total).toBe(43)
})
test('a delayed previous head cannot undo rollback or extend grace after an outage', async () => {
  const { db, s } = await setup()
  await sync(s, first)
  await sync(s, second)
  const before = await s.readHead()
  const delayed = await db.head()
  const target = before.head?.previous
  if (!target) throw Error()
  await s.commit(before, { kind: 'rollback', target })
  const actual = db.head
  db.head = async () => delayed
  expect((await s.open())?.active?.id).toBe(target)
  db.head = actual
  const base = await s.readHead()
  await s.commit(base, { kind: 'observe' })
  const now = Date.now()
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    db.head = async () => {
      throw Error('storage failure')
    }
    expect(await s.open()).toMatchObject({
      active: { id: target },
      previous: null,
      sync: { degraded: true },
    })
    vi.setSystemTime(now + 300001)
    await expect(s.open()).rejects.toThrow('storage failure')
  } finally {
    vi.useRealTimers()
  }
})
test('an in-flight read overtaken by publish cannot replace the new snapshot', async () => {
  const { db, s } = await setup()
  await sync(s, first)
  const stale = await db.head()
  const head = db.head
  const gate = Promise.withResolvers<void>()
  db.head = async () => {
    await gate.promise
    return stale
  }
  const inFlight = s.open()
  db.head = head
  await sync(s, second)
  gate.resolve()
  expect((await inFlight)?.active?.version).toBe('1.0.1401')
})
test('damage survives heartbeat, checkpoint and stale reads until a new active ID is published', async () => {
  const { db, s } = await setup()
  await sync(s, first)
  const v = await s.open()
  const stale = await db.head()
  if (!v?.active) throw Error()
  const read = db.read
  db.read = async () => null
  await expect(s.readRow(v.active, { id: v.active.id, row: 0, key: 'a' })).rejects.toThrow()
  db.read = read
  await s.commit(await s.readHead(), { kind: 'observe' })
  const head = db.head
  db.head = async () => stale
  expect((await s.open())?.sync.degraded).toBe(true)
  db.head = head
  await step(s, second)
  expect((await s.open())?.sync.degraded).toBe(true)
  await sync(s, second)
  expect((await s.open())?.sync.degraded).toBe(false)
})
test('quarantine deduplicates before capacity and drops only versions at or below the published floor', async () => {
  const { s } = await setup()
  async function quarantine(num: number, version: string | null) {
    await s.commit(await s.readHead(), {
      kind: 'quarantine',
      entry: { digest: String(num), at: 1, reason: 'test', version },
    })
  }
  for (let i = 0; i < 14; i++) await quarantine(i, i === 0 ? '1.0.1400' : '1.0.1')
  await quarantine(14, '1.0.2000')
  await quarantine(15, null)
  await quarantine(15, null)
  expect((await s.readHead()).head?.paused).toBe(false)
  await sync(s, first)
  expect((await s.readHead()).head?.quarantined.map((q) => q.digest)).toEqual(['14', '15'])
})
test('a malformed manifest retains a usable version for later quarantine pruning', async () => {
  const { s } = await setup()
  await expect(step(s, fixture('bad/invalid-record-path'))).rejects.toThrow('invalid manifest')
  expect((await s.readHead()).head?.quarantined[0].version).toBe('1.0.1400')
  await sync(s, second)
  expect((await s.readHead()).head?.quarantined).toEqual([])
})

test('a stale category list is retried only after a durable delay and can recover', async () => {
  const { db, s } = await setup()
  let damaged = true
  let reads = 0
  const src: Source = async (file) => {
    if (file === 'categories.json') {
      reads++
      if (damaged) return json(null)
    }
    return first(file)
  }
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    await expect(sync(s, src)).rejects.toThrow('deferred')
    expect(reads).toBe(1)
    const h = (await s.readHead()).head
    expect(h?.pending).toBeNull()
    expect(h?.quarantined).toEqual([])
    const fresh = store(db)
    damaged = false
    vi.setSystemTime(Date.now() + 59999)
    expect(await step(fresh, src)).toBe('deferred')
    expect(reads).toBe(1)
    vi.setSystemTime(Date.now() + 1)
    await sync(fresh, src)
    expect(reads).toBe(2)
    expect((await fresh.readHead()).head?.retry).toBeUndefined()
    expect((await fresh.open())?.active?.total).toBe(46)
  } finally {
    vi.useRealTimers()
  }
})
test('only the same bad file bytes after a delay quarantine a pending candidate', async () => {
  const { db, s } = await setup()
  await sync(s, first)
  let content = 1
  const src: Source = async (f) => (f.startsWith('sentences/') ? json(content) : second(f))
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    await expect(sync(s, src)).rejects.toThrow('deferred')
    const h = (await s.readHead()).head
    expect(h?.pending?.version).toBe('1.0.1401')
    content = 2
    vi.setSystemTime(Date.now() + 60000)
    expect(await step(store(db), src, true)).toBe('deferred')
    expect(await step(s, src)).toBe('deferred')
    expect((await s.readHead()).head?.quarantined).toEqual([])
    vi.setSystemTime(Date.now() + 60000)
    await expect(step(s, src)).rejects.toThrow('confirmed integrity mismatch')
    expect(await step(s, src)).toBe('quarantined')
    const last = (await s.readHead()).head
    expect(last?.retry).toBeUndefined()
    expect(last?.pending).toBeNull()
    expect(last?.active?.version).toBe('1.0.1400')
  } finally {
    vi.useRealTimers()
  }
})
test('a new manifest can replace a deferred category list', async () => {
  const { s } = await setup()
  expect(await step(s, async (f) => (f === 'categories.json' ? json(null) : first(f)))).toBe(
    'deferred',
  )
  await sync(s, second)
  const h = (await s.readHead()).head
  expect(h?.retry).toBeUndefined()
  expect(h?.active?.version).toBe('1.0.1401')
  expect(h?.quarantined).toEqual([])
})
test('an entirely empty bundle is quarantined only once without replacing active', async () => {
  const { s } = await setup()
  await sync(s, first)
  const m = validated(bundle, parse(await second('version.json'))),
    empty = json([])
  for (const entry of m.sentences)
    Object.assign(entry, {
      size: empty.length,
      sha256: createHash('sha256').update(empty).digest('base64'),
    })
  const src: Source = async (f) =>
    f === 'version.json' ? json(m) : f === 'categories.json' ? second(f) : empty
  await expect(sync(s, src)).rejects.toThrow('empty bundle')
  expect(await step(s, src)).toBe('quarantined')
  const h = (await s.readHead()).head
  expect(h?.quarantined).toMatchObject([{ version: '1.0.1401', reason: 'empty bundle' }])
  expect(h?.active?.version).toBe('1.0.1400')
  expect(h?.pending).toBeNull()
})
test('the final sentinel excludes oversized records and invalid windows never draw', () => {
  const snap = { id: 's', parts: [{ key: 'a', starts: [0, 1, 1], count: 2 }] } as Snapshot
  const random = vi.fn((n: number) => n - 1)
  for (const [min, max] of [
    [-1, 5],
    [4, 3],
    [0, 1001],
    [0, NaN],
    [0.5, 4],
    [2, 1000],
  ]) {
    expect(pick(snap, { keys: [], min, max }, random)).toBeNull()
  }
  expect(random).not.toHaveBeenCalled()
  expect(pick(snap, { keys: [], min: 0, max: 1000 }, random)?.row).toBe(0)
})
