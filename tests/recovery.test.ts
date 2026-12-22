import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { memory } from '../packages/core/memory.ts'
import { store } from '../packages/core/store.ts'
import { files } from '../packages/store-fs/index.ts'
import { step, sync, upstream } from '../packages/sync/index.ts'
import { fixture } from './fixtures.ts'

test.each([301, 302, 303, 307, 308])(
  'upstream rejects HTTP %i without following Location',
  async (status) => {
    const response = new Response('redirect', {
      status,
      headers: { Location: 'https://example.org/other' },
    })
    const send = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response)
    try {
      await expect(upstream('version.json')).rejects.toThrow(`upstream ${status}`)
      expect(send).toHaveBeenCalledTimes(1)
      expect(send.mock.calls[0][1]?.redirect).toBe('manual')
      expect(response.bodyUsed).toBe(true)
    } finally {
      send.mockRestore()
    }
  },
)
test('SQLite releases the write lock and rolls back an uncommitted head on process death', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'hitokoto-kill-'))
  const f = await files(tmp)
  try {
    const s = store(f.backend)
    await s.commit(await s.readHead(), { kind: 'init' })
    const before = await s.readHead()
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
 import {DatabaseSync} from "node:sqlite"
 const db=new DatabaseSync("control.db")
 db.exec("BEGIN IMMEDIATE; DELETE FROM head")
 console.log("locked")
 setInterval(()=>{},5000)`,
      ],
      { cwd: tmp, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] },
    )
    try {
      await Promise.race([
        once(child.stdout, 'data'),
        once(child, 'exit').then(() => {
          throw Error('failed to lock')
        }),
      ])
    } finally {
      if (child.exitCode === null) {
        const exit = once(child, 'exit')
        child.kill('SIGKILL')
        await exit
      }
    }
    expect((await s.readHead()).token).toBe(before.token)
    expect(await s.commit(before, { kind: 'observe' })).toBe('applied')
  } finally {
    f.close()
    await rm(tmp, { recursive: true, force: true })
  }
})
test('a confirmed bad digest is isolated, transient failures can resume', async () => {
  const { db } = memory(),
    s = store(db)
  await s.commit(await s.readHead(), { kind: 'init' })
  const src = fixture('bad/integrity-mismatch')
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    await expect(sync(s, src)).rejects.toThrow('deferred')
    vi.setSystemTime(Date.now() + 60000)
    await expect(sync(s, src)).rejects.toThrow('integrity')
  } finally {
    vi.useRealTimers()
  }
  expect(await step(s, src)).toBe('quarantined')
  const base = await s.readHead()
  const digest = base.head?.quarantined[0].digest
  if (!digest) throw Error()
  await s.commit(base, { kind: 'clear_quarantine', digest })
  await expect(
    step(s, async () => {
      throw Error('404')
    }),
  ).rejects.toThrow('404')
  expect((await s.readHead()).head?.quarantined).toHaveLength(0)
  await sync(s, fixture('v1.0.1'))
  expect((await s.open())?.active?.total).toBe(43)
})
test('stale reads expire five minutes after successful validation', async () => {
  const { db } = memory(),
    s = store(db)
  await s.commit(await s.readHead(), { kind: 'init' })
  await sync(s, fixture())
  const now = Date.now()
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(now)
    await s.open()
    db.head = async () => {
      throw Error('offline')
    }
    vi.setSystemTime(now + 31000)
    expect((await s.open())?.sync.degraded).toBe(true)
    vi.setSystemTime(now + 300001)
    await expect(s.open()).rejects.toThrow('offline')
  } finally {
    vi.useRealTimers()
  }
})
