import type { D1Database, R2Bucket } from '@cloudflare/workers-types'
import worker from '../apps/worker/index.ts'
import { check, enc, hash, pick } from '../packages/core/layout.ts'
import { type Backend, cache, reader, store } from '../packages/core/store.ts'
import { createApp } from '../packages/http/index.ts'
import { d1, schema } from '../packages/store-d1/index.ts'
import { r2 } from '../packages/store-r2/index.ts'
import { step } from '../packages/sync/index.ts'

type Env = { BUCKET: R2Bucket; DB?: D1Database; AUTH_HASH: string }
const app = createApp(),
  warm = cache()
export default {
  scheduled: worker.scheduled,
  async fetch(req: Request, env: Env) {
    if (
      !env.AUTH_HASH ||
      (await hash(enc.encode(req.headers.get('Authorization') ?? ''))) !== env.AUTH_HASH
    )
      return new Response(null, { status: 404 })
    const url = new URL(req.url),
      op = url.pathname.slice(1)
    const prefix = url.searchParams.get('build') === '1' ? 'build/' : 'v1/'
    const db = env.DB ? d1(env.DB, prefix) : r2(env.BUCKET, prefix)
    let reads = 0
    const measured: Backend = {
      ...db,
      async head() {
        reads++
        return db.head()
      },
      async read(k, b) {
        reads++
        return db.read(k, b)
      },
      async stat(k) {
        reads++
        return db.stat(k)
      },
    }
    const s = store(measured, op.startsWith('warm') ? warm : cache())
    try {
      if (op === 'check-s3') {
        const view = await s.open()
        check(view?.active)
        const ref = await s.probePart(view.active.items[3])
        check(ref)
        return Response.json({
          version: view.active.version,
          total: view.active.total,
          part: ref.count,
        })
      }
      if (op.startsWith('stage-')) {
        if (op === 'stage-ping')
          return app.fetch(new Request(new URL('/ping', url)), { reader: reader(s) })
        if (op === 'stage-get') {
          const raw = await measured.head()
          check(raw)
          return Response.json({ size: raw.bytes.length })
        }
        const view = await s.open()
        check(view?.active)
        const row = pick(view.active, { keys: [], min: 0, max: 1000 })
        check(row)
        if (op === 'stage-index') return Response.json({ row: row.row })
        const bytes = await s.readRow(view.active, row)
        return Response.json({ size: bytes.length })
      }
      if (op === 'init') {
        if (env.DB) await env.DB.exec(schema)
        return Response.json(await s.commit(await s.readHead(), { kind: 'init' }))
      }
      if (op === 'seed') {
        const key = url.searchParams.get('key') ?? ''
        check(
          /^v1\/(head|indexes\/[a-f0-9]{64}|parts\/1\/[a-z]\/[a-f0-9]{64}\.(bin|idx))$/.test(key),
        )
        const b = new Uint8Array(await req.arrayBuffer())
        await r2(env.BUCKET, '').create(key, b, await hash(b))
        return Response.json(true)
      }
      if (op === 'raw') {
        const key = url.searchParams.get('key') ?? ''
        check(/^(version|categories|sentences\/[a-z])\.json$/.test(key))
        const b = new Uint8Array(await req.arrayBuffer())
        await r2(env.BUCKET).create(`input/${key}`, b, await hash(b))
        return Response.json(true)
      }
      if (op.startsWith('step')) {
        const result = await step(
          s,
          async (f) => {
            const b = await r2(env.BUCKET).read(`input/${f}`)
            check(b)
            return b
          },
          op.includes('split'),
        )
        return Response.json({ result, reads })
      }
      if (op === 'rollback') {
        const base = await s.readHead(),
          target = base.head?.previous
        check(target)
        return Response.json(await s.commit(base, { kind: 'rollback', target }))
      }
      if (op === 'cas') {
        const base = await s.readHead()
        return Response.json(await s.commit(base, { kind: 'observe' }))
      }
      if (op === 'info') {
        const h = await s.readHead()
        return Response.json({
          n: h.head?.pending?.refs.length,
          version: h.head?.active?.version,
          size: (await db.head())?.bytes.length,
        })
      }
      if (op.startsWith('warm') || op.startsWith('cold')) {
        url.pathname = url.searchParams.get('route') ?? '/'
        const res = await app.fetch(
          new Request(url, { method: req.method, headers: req.headers }),
          { reader: reader(s) },
        )
        res.headers.set('X-Reads', String(reads))
        return res
      }
      return new Response(null, { status: 404 })
    } catch (e) {
      return Response.json(
        { error: e instanceof Error ? e.message : 'error', reads },
        { status: 500 },
      )
    }
  },
}
