import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import { reader, store } from '../../packages/core/store.ts'
import { createApp } from '../../packages/http/index.ts'
import { files } from '../../packages/store-fs/index.ts'
import { type Source, sync, upstream } from '../../packages/sync/index.ts'

const [command = 'serve', directory = '.data/local', input] = process.argv.slice(2)
const fs = await files(directory)
const s = store(fs.backend)
if (command === 'serve') {
  const app = createApp(),
    facade = reader(s)
  let opening: ReturnType<typeof s.open> | undefined
  const resolving = new Map<string, ReturnType<typeof s.resolve>>()
  const services = {
    reader: {
      ...facade,
      open() {
        opening ??= facade.open().finally(() => {
          opening = undefined
        })
        return opening
      },
      resolve(id: string) {
        const existing = resolving.get(id)
        if (existing) return existing
        const pending = facade.resolve(id).finally(() => {
          resolving.delete(id)
        })
        resolving.set(id, pending)
        return pending
      },
    },
  }
  const handler = (req: Request) => app.fetch(req, services)
  const port = Number(process.env.PORT ?? 3000),
    hostname = process.env.HOST ?? '127.0.0.1'
  if ('Bun' in globalThis) {
    const bun = (globalThis as unknown as { Bun: unknown }).Bun as {
      serve: (opts: unknown) => { port: number }
    }
    console.log(bun.serve({ fetch: handler, port, hostname }).port)
  } else serve({ fetch: handler, port, hostname }, (info) => console.log(info.port))
} else {
  try {
    const base = await s.readHead()
    const src: Source = input
      ? async (file) => new Uint8Array(await readFile(join(input, file)))
      : upstream
    async function apply(action: Parameters<typeof s.commit>[1]) {
      if ((await s.commit(base, action)) !== 'applied') throw Error('head changed, retry command')
    }
    if (command === 'init') await apply({ kind: 'init' })
    else if (command === 'sync') await sync(s, src)
    else if (command === 'rollback' && base.head?.previous)
      await apply({ kind: 'rollback', target: base.head.previous })
    else if (command === 'resume') await apply({ kind: 'resume' })
    else if (command === 'clear' && input) await apply({ kind: 'clear_quarantine', digest: input })
    else throw Error('unknown or unavailable operation')
    const h = (await s.readHead()).head
    console.log({ version: h?.active?.version, total: h?.active?.total, revision: h?.generation })
  } finally {
    fs.close()
  }
}
