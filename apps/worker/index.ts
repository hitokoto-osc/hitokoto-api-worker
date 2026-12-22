import type { D1Database, R2Bucket } from '@cloudflare/workers-types'
import { cache, reader, store } from '../../packages/core/store.ts'
import { createApp } from '../../packages/http/index.ts'
import { d1 } from '../../packages/store-d1/index.ts'
import { r2 } from '../../packages/store-r2/index.ts'
import { step, upstream } from '../../packages/sync/index.ts'

type Env = { BUCKET: R2Bucket; DB?: D1Database; PREFIX: string; SYNC_MODE?: string }
const app = createApp()
const caches = new Map<string, ReturnType<typeof cache>>()
function services(env: Env) {
  const prefix = env.PREFIX
  if (!prefix) throw Error('unique PREFIX required')
  const namespace = `${env.DB ? 'd1' : 'r2'}:${prefix}`
  if (!caches.has(namespace)) caches.set(namespace, cache())
  return store(env.DB ? d1(env.DB, prefix) : r2(env.BUCKET, prefix), caches.get(namespace))
}
export default {
  fetch(req: Request, env: Env) {
    return app.fetch(req, { reader: reader(services(env)) })
  },
  async scheduled(_event: unknown, env: Env) {
    if (env.SYNC_MODE === 'worker') await step(services(env), upstream, true)
  },
}
