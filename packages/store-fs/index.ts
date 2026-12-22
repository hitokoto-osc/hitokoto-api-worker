import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { type Bytes, check, hash } from '../core/layout.ts'
import type { Backend } from '../core/store.ts'

type Database = {
  exec(sql: string): unknown
  prepare(sql: string): { get(): unknown; run(...args: (string | Bytes)[]): unknown }
  close(): void
}
function syncDir(dir: string) {
  if (process.platform === 'win32') return
  const fd = openSync(dir, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}
function ensure(dir: string) {
  if (!existsSync(dir)) {
    ensure(dirname(dir))
    mkdirSync(dir, { recursive: true })
    syncDir(dirname(dir))
  }
}
async function retry<T>(op: () => T) {
  for (let i = 0; ; i++) {
    try {
      return op()
    } catch (e) {
      if (
        i >= 6 ||
        !['EBUSY', 'EPERM', 'EACCES', 'SQLITE_BUSY', 'ERR_SQLITE_ERROR'].includes(
          (e as NodeJS.ErrnoException).code ?? '',
        )
      )
        throw e
      await delay(10 * 2 ** i)
    }
  }
}
export async function files(directory: string) {
  const root = resolve(directory)
  ensure(root)
  const file = join(root, 'control.db')
  const db: Database =
    'Bun' in globalThis
      ? new (await import('bun:sqlite' as string)).Database(file, { create: true })
      : new (await import('node:sqlite')).DatabaseSync(file)
  db.exec(
    'PRAGMA busy_timeout=2000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=EXTRA; CREATE TABLE IF NOT EXISTS head (id INTEGER PRIMARY KEY,revision TEXT,body BLOB)',
  )
  function locked<T>(work: () => T) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const v = work()
      db.exec('COMMIT')
      return v
    } catch (e) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // SQLite may already have rolled back. Preserve the first error for retry().
      }
      throw e
    }
  }
  const current = () =>
    db.prepare('SELECT revision,body FROM head WHERE id=1').get() as
      | { revision: string; body: Bytes }
      | undefined
  const backend: Backend = {
    async head() {
      const h = await retry(current)
      return h ? { token: h.revision, bytes: new Uint8Array(h.body) } : null
    },
    async swap(token, b, rev) {
      return retry(() =>
        locked(() => {
          if ((current()?.revision ?? null) !== token) return false
          db.prepare('INSERT OR REPLACE INTO head VALUES (1,?,?)').run(rev, b)
          return true
        }),
      )
    },
    async read(key, range) {
      return retry(() => {
        const dest = join(root, key)
        try {
          if (!range) return new Uint8Array(readFileSync(dest))
          const fd = openSync(dest, 'r'),
            data = new Uint8Array(range.size)
          try {
            check(readSync(fd, data, 0, data.length, range.offset) === data.length, 'short read')
            return data
          } finally {
            closeSync(fd)
          }
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
          throw e
        }
      })
    },
    async stat(key) {
      const b = await backend.read(key)
      return b ? { size: b.length, sha: await hash(b) } : null
    },
    async create(key, b, sha) {
      const dest = join(root, key),
        dir = dirname(dest),
        tmp = `${dest}.${crypto.randomUUID()}`
      ensure(dir)
      try {
        const fd = openSync(tmp, 'wx')
        try {
          writeFileSync(fd, b)
          fsyncSync(fd)
        } finally {
          closeSync(fd)
        }
        await retry(() =>
          locked(() => {
            if (!existsSync(dest)) renameSync(tmp, dest)
            syncDir(dir)
          }),
        )
        check((await backend.stat(key))?.sha === sha, 'file collision')
      } finally {
        if (existsSync(tmp)) unlinkSync(tmp)
      }
    },
  }
  return { backend, close: () => db.close() }
}
