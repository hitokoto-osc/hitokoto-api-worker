import { expect, test } from 'vitest'
import {
  build,
  decodeIndex,
  encodeIndex,
  json,
  lazyIndex,
  pick,
  slice,
} from '../packages/core/layout.ts'
import { memory } from '../packages/core/memory.ts'
import { store } from '../packages/core/store.ts'
import { sync } from '../packages/sync/index.ts'
import { fixture } from './fixtures.ts'

const key = { key: 'a', source: '0'.repeat(64) }
test('one reusable encoding buffer preserves complete multibyte rows across block boundaries', async () => {
  const row = (id: number, hitokoto: string) => ({ id, length: id, hitokoto })
  const limit = 65524 - json(row(1, '')).length
  const list = [row(1, 'a'.repeat(limit)), row(2, '猫'.repeat(16000)), row(3, '🐱'.repeat(14000))]
  const result = await build(key, list)
  expect(result.blocks.map((b) => b.first)).toEqual([0, 1, 2])
  expect(result.blocks[0].size).toBe(65536)
  for (const b of result.blocks)
    expect(slice(result.body.subarray(b.offset, b.offset + b.size), 0, 1)).toEqual(
      json(list[b.first]),
    )
  await expect(build(key, [row(1, 'a'.repeat(limit + 1))])).rejects.toThrow('oversize')
})
test('cold lookup reads two endpoints without materializing unrelated block descriptors', async () => {
  const db = memory().db,
    s = store(db)
  await s.commit(await s.readHead(), { kind: 'init' })
  await sync(s, fixture())
  const eager = (await s.open())?.active
  const cold = (await store(db).open())?.active
  if (!cold || !eager) throw Error()
  for (const part of cold.parts) {
    expect(part.startAt).toBeTypeOf('function')
    Object.defineProperty(part, 'starts', {
      get() {
        throw Error('eager lengths')
      },
    })
    if (part.key !== 'k')
      Object.defineProperty(part, 'blocks', {
        get() {
          throw Error('eager blocks')
        },
      })
  }
  const q = { keys: [], min: 0, max: 30 }
  expect(pick(cold, q, () => 0)).toEqual(pick(eager, q, () => 0))
  const r = pick(cold, { ...q, keys: ['k'] })
  if (!r) throw Error()
  expect(await s.readRow(cold, r)).toEqual(await s.readRow(eager, r))
})
test('lazy windows match eager windows, including empty and oversized-only categories', async () => {
  for (const lengths of [[], [1001], [0, 2, 2, 1000, 1002]]) {
    const p = await build(
      key,
      lengths.map((length, id) => ({ id, length, hitokoto: 'a' })),
    )
    const starts = Array.from(
      { length: Math.min(lengths.at(-1) ?? 0, 1000) + 2 },
      (_, i) => lengths.filter((x) => x < i).length,
    )
    const bytes = encodeIndex({ starts, blocks: p.blocks })
    const lazy = lazyIndex(bytes, p.ref)
    expect(lazy.blocks).toEqual(decodeIndex(bytes, p.ref).blocks)
    for (const i of [0, 1, 2, 3, 999, 1000, 1001])
      expect(lazy.startAt?.(i)).toBe(starts.at(Math.min(i, starts.length - 1)))
  }
})
