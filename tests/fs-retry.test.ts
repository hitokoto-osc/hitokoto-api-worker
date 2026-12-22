import * as fs from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test, vi } from 'vitest'
import { files } from '../packages/store-fs/index.ts'

vi.mock('node:fs', { spy: true })
const busy = (code: string) => Object.assign(new Error('temporary failure'), { code })
test('an automatic SQLite rollback cannot mask a retryable COMMIT failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hitokoto-db-'))
  const f = await files(dir)
  try {
    const real = DatabaseSync.prototype.exec
    let commits = 0
    const spy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      if (sql === 'COMMIT' && ++commits === 1) {
        real.call(this, 'ROLLBACK')
        throw busy('SQLITE_BUSY')
      }
      return real.call(this, sql)
    })
    expect(await f.backend.swap(null, new Uint8Array([7]), 'v1')).toBe(true)
    expect(commits).toBe(2)
    expect(spy.mock.calls.filter(([s]) => s === 'ROLLBACK')).toHaveLength(1)
  } finally {
    vi.restoreAllMocks()
    f.close()
    await rm(dir, { recursive: true, force: true })
  }
})
test('head, full reads and ranges retry transient lock errors and preserve missing-object semantics', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hitokoto-read-'))
  const f = await files(dir)
  try {
    await f.backend.swap(null, new Uint8Array([42]), 'v1')
    const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementationOnce(() => {
      throw busy('SQLITE_BUSY')
    })
    expect((await f.backend.head())?.token).toBe('v1')
    expect(prepare).toHaveBeenCalledTimes(2)
    await writeFile(join(dir, 'part'), new Uint8Array([4, 5, 6]))
    vi.mocked(fs.readFileSync).mockImplementationOnce(() => {
      throw busy('EACCES')
    })
    expect(await f.backend.read('part')).toEqual(new Uint8Array([4, 5, 6]))
    vi.mocked(fs.openSync).mockImplementationOnce(() => {
      throw busy('EPERM')
    })
    vi.mocked(fs.readSync).mockImplementationOnce(() => {
      throw busy('EBUSY')
    })
    expect(await f.backend.read('part', { first: 0, size: 1, offset: 1, sha: '' })).toEqual(
      new Uint8Array([5]),
    )
    expect(await f.backend.read('missing')).toBeNull()
  } finally {
    vi.restoreAllMocks()
    f.close()
    await rm(dir, { recursive: true, force: true })
  }
})
