import { Hono } from 'hono'
import { check, dec, draw, pick, type Query, type RowRef, type Snapshot } from '../core/layout.ts'
import { parseJson, sentence, validated } from '../core/schema.ts'
import type { PublicView, SnapshotReader } from '../core/store.ts'
import { gbk } from './gbk.ts'

const headers = {
  'Content-Security-Policy':
    "default-src 'self';base-uri 'self';font-src 'self' https: data:;form-action 'self';frame-ancestors 'self';img-src 'self' data:;object-src 'none';script-src 'self';script-src-attr 'none';style-src 'self' https: 'unsafe-inline';upgrade-insecure-requests",
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'cross-origin',
  'Origin-Agent-Cluster': '?1',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'X-DNS-Prefetch-Control': 'off',
  'X-Download-Options': 'noopen',
  'X-Frame-Options': 'SAMEORIGIN',
  'X-Permitted-Cross-Domain-Policies': 'none',
  'X-XSS-Protection': '0',
  'Cache-Control': 'no-store',
}
const falsy = ['', '0', 'false', 'null', 'undefined']
function length(value: string | null) {
  const s = (value ?? '').replace(/^[\s\u0085]*\+?/, '')
  const hex = /^0x/i.test(s)
  const digits = hex ? s.slice(2).match(/^[\da-f]+/i) : s.match(/^\d+/)
  return digits ? Math.min(1001, Number.parseInt(digits[0], hex ? 16 : 10)) : 0
}
function integer(v: string) {
  if (!/^[+-]?[0-9]+$/.test(v)) return false
  const n = BigInt(v)
  return n >= -(1n << 63n) && n < 1n << 63n
}
export type HttpQuery = Query & {
  encode: 'json' | 'text' | 'js'
  select: string
  cb: string
  gbk: boolean
  badCharset: boolean
  badCallback: boolean
}
export function query(p: URLSearchParams): HttpQuery {
  const values = (k: string) => p.getAll(k)
  const single = (k: string) => {
    const a = values(k)
    return a.length === 1 ? a[0] : ''
  }
  const min = length(p.get('min_length')),
    max = length(p.get('max_length'))
  const select = values('select'),
    cb = single('callback'),
    cs = single('charset'),
    encode = single('encode')
  return {
    keys: falsy.includes(single('c')) && values('c').length === 1 ? [] : values('c'),
    min,
    max: max > min && max <= 1000 ? max : 30,
    encode: encode === 'text' || encode === 'js' ? encode : 'json',
    select:
      !select.length || ['null', 'undefined'].includes(single('select'))
        ? '.hitokoto'
        : select.join(','),
    cb: falsy.includes(cb) ? '' : cb,
    gbk: /^gbk$/i.test(cs),
    badCharset:
      values('charset').length > 1 || (!falsy.includes(cs) && (cs === 'true' || integer(cs))),
    badCallback:
      cb.length > 128 ||
      values('callback').length > 1 ||
      (!falsy.includes(cb) && !cb.split('.').every((x) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(x))),
  }
}
type Bindings = {
  reader: SnapshotReader
  random?: typeof draw
  clock?: () => number
  serverId?: string
}
const utf = (status: number, body: unknown, extra?: Record<string, string>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...extra },
  })
async function readPayload(reader: SnapshotReader, view: Snapshot, at: RowRef) {
  const body = dec.decode(await reader.readRow(view, at))
  const row = validated(sentence, parseJson(body))
  check(row.type === at.key, 'category mismatch')
  return { body, text: row.hitokoto }
}
async function lookup(reader: SnapshotReader, v: PublicView, q: Query, random = draw) {
  if (!v.active) throw Error('empty')
  const r = pick(v.active, q, random)
  if (!r) return null
  try {
    return await readPayload(reader, v.active, r)
  } catch {
    if (v.previous) {
      const prev = await reader.resolve(v.previous)
      const alt = pick(prev, q, random)
      if (alt) return readPayload(reader, prev, alt)
    }
    throw Error('unavailable')
  }
}
export function createApp() {
  const app = new Hono<{ Bindings: Bindings }>()
  app.all('*', async (c) => {
    const req = c.req.raw
    const id = req.headers.get('X-Request-Id') ?? ''
    const preflight = req.method === 'OPTIONS' && !!req.headers.get('Access-Control-Request-Method')
    const internal = c.req.path.startsWith('/internal/')
    const res = internal
      ? utf(404, { name: 'NotFoundError', message: 'Not Found', status: 404 })
      : preflight
        ? new Response(null, { status: 204 })
        : await handle(req, c.env)
    const out = res.headers
    for (const [name, value] of Object.entries(headers)) out.set(name, value)
    out.set('X-Request-Id', /^[A-Za-z0-9._:-]{1,128}$/.test(id) ? id : crypto.randomUUID())
    if (!internal) {
      out.set('Vary', 'Origin')
      if (req.method !== 'OPTIONS' || preflight) out.set('Access-Control-Allow-Origin', '*')
      if (preflight) {
        out.set('Access-Control-Allow-Methods', 'GET,HEAD')
        const requested = req.headers.get('Access-Control-Request-Headers')
        if (requested) out.set('Access-Control-Allow-Headers', requested)
      } else if (req.method !== 'OPTIONS') out.set('Access-Control-Expose-Headers', 'X-Request-Id')
    }
    return req.method === 'HEAD' ? new Response(null, { status: res.status, headers: out }) : res
  })
  return app
}
async function handle(req: Request, env: Bindings) {
  const url = new URL(req.url),
    path = url.pathname
  const ts = env?.clock?.() ?? Date.now()
  const error = (status: number, message: string) => ({ status, message, data: [], ts })
  const busy = () => utf(503, error(503, 'Service Unavailable'), { 'Retry-After': '60' })
  const ok = { status: 200, message: 'ok', data: {}, ts }
  if (!['/', '/ping', '/ready', '/status'].includes(path))
    return utf(404, { name: 'NotFoundError', message: 'Not Found', status: 404 })
  if (!['GET', 'HEAD'].includes(req.method) && !(path === '/' && req.method === 'OPTIONS'))
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { Allow: path === '/' ? 'GET, HEAD, OPTIONS' : 'HEAD, GET' },
    })
  if (path === '/ready') {
    const v = await env.reader.open().catch(() => null)
    return v?.active && !v.sync.degraded ? utf(200, ok) : busy()
  }
  const q = query(url.searchParams)
  if (q.badCharset)
    return utf(500, {
      name: 'TypeError',
      message: 'ctx.query.charset.toLocaleLowerCase is not a function',
      status: 500,
    })
  if (q.badCallback) return utf(400, error(400, 'Invalid callback'))
  function render(status: number, body: string, mime = 'application/json', obj = true) {
    if (q.cb) {
      body = `;${q.cb}(${obj ? body : JSON.stringify(body)});`
        .replaceAll('\u2028', '\\u2028')
        .replaceAll('\u2029', '\\u2029')
      mime = 'text/javascript'
    }
    return new Response(q.gbk ? gbk(body) : body, {
      status,
      headers: { 'Content-Type': `${mime}; charset=${q.gbk ? 'gbk' : 'utf-8'}` },
    })
  }
  if (path === '/ping') return render(200, JSON.stringify(ok))
  if (path === '/status') {
    const view = await env.reader.open().catch(() => null)
    const s = view?.active
    const hitokoto = s
      ? { category: s.order, total: s.total, last_updated: s.updated, bundle_version: s.version }
      : null
    const sync = view?.sync ?? {
      state: 'error',
      target_version: null,
      completed: 0,
      total: 0,
      checked_at: null,
      degraded: true,
    }
    return render(
      200,
      JSON.stringify({
        name: 'Hitokoto API Worker',
        version: '0.1.0',
        message: 'ok',
        website: 'https://hitokoto.cn',
        server_id: env.serverId ?? 'worker',
        feedback: {},
        copyright: 'Hitokoto',
        now: new Date(ts).toISOString(),
        ts,
        requests: null,
        server_status: { memory: null, load: null, hitokoto, sync },
      }),
    )
  }
  if (q.min > q.max)
    return render(400, JSON.stringify(error(400, '`max_length` 不能小于 `min_length`！')))
  try {
    const v = await env.reader.open()
    if (!v) return busy()
    const row = await lookup(env.reader, v, q, env.random)
    if (!row) return render(400, JSON.stringify(error(400, '很抱歉，没有分类有句子符合长度区间。')))
    const { body, text } = row
    if (q.encode === 'text' || q.encode === 'js') {
      if (q.encode === 'text') return render(200, text, 'text/plain', false)
      return render(
        200,
        '(function hitokoto(){var hitokoto=' +
          JSON.stringify(text) +
          ';var dom=document.querySelector(' +
          JSON.stringify(q.select) +
          ');Array.isArray(dom)?dom[0].innerText=hitokoto:dom.innerText=hitokoto;})()',
        'application/javascript',
        false,
      )
    }
    return render(200, body, 'application/json', false)
  } catch {
    return busy()
  }
}
