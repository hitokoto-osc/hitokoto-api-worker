import { serve } from '@hono/node-server'
import { reader, store } from '../../packages/core/store.ts'
import { createApp } from '../../packages/http/index.ts'
import { files } from '../../packages/store-fs/index.ts'

const [command = 'serve', directory = '.data/local', input] = process.argv.slice(2)
if (command === 'serve') {
  const fs = await files(directory)
  const s = store(fs.backend)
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
  const { runSync } = await import('./sync.ts')
  await runSync(command, directory, input)
}
