import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { Miniflare } from 'miniflare'

const tmp = await mkdtemp(join(tmpdir(), 'hitokoto-e2e-'))
const entry = 'apps/server/index.ts'
const bundle = 'tests/fixtures/bundle/v1.0.1'
let reference
async function suite(runtime, base, headers = {}, prefix = '') {
  const get = (query, method = 'GET') => fetch(base + prefix + query, { method, headers })
  const result = []
  for (const q of [
    '?c=k',
    '?c=k&encode=js&select=%23test',
    '?c=k&charset=gbk',
    '?c=k&callback=hit.test',
    '?c=k&encode=text',
  ]) {
    const r = await get(q)
    assert.equal(r.status, 200, `${runtime} ${q}`)
    assert.equal(r.headers.get('X-Content-Type-Options'), 'nosniff')
    result.push(Buffer.from(await r.arrayBuffer()).toString('base64'))
  }
  if (reference) assert.deepEqual(result, reference)
  reference = result
  assert.equal((await get('?c=l')).status, 400)
  assert.equal((await get('?charset=true')).status, 500)
  assert.equal((await get('?callback=bad()')).status, 400)
  assert.equal((await get('?c=k', 'HEAD')).status, 200)
  assert.equal((await (await get('?c=k', 'HEAD')).text()).length, 0)
  assert.equal((await get('?c=k', 'OPTIONS')).status, 200)
  assert.equal(
    (
      await fetch(base + prefix, {
        method: 'OPTIONS',
        headers: { ...headers, 'Access-Control-Request-Method': 'GET' },
      })
    ).status,
    204,
  )
  const p = await get(prefix ? '?route=/status' : 'status')
  assert.equal((await p.json()).server_status.hitokoto.total, 43)
  console.log(runtime, 'HTTP OK', createHash('sha256').update(result.join('|')).digest('hex'))
}
async function server(runtime) {
  const proc = spawn(runtime, [entry, 'serve', tmp], {
    windowsHide: true,
    env: { ...process.env, PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  try {
    const [chunk] = await Promise.race([
      once(proc.stdout, 'data'),
      once(proc, 'exit').then(() => {
        throw Error('server died')
      }),
    ])
    const port = Number(String(chunk).trim())
    assert(port)
    await suite(runtime, `http://127.0.0.1:${port}/`)
  } finally {
    if (proc.exitCode === null) {
      const exit = once(proc, 'exit')
      proc.kill()
      await exit
    }
  }
}
try {
  const cli = 'apps/server/sync-cli.ts'
  execFileSync('node', [cli, 'init', tmp])
  execFileSync('bun', [cli, 'sync', tmp, bundle])
  await server('node')
  execFileSync('node', [entry, 'sync', tmp, bundle])
  assert.equal(
    JSON.parse(execFileSync('node', [cli, 'status', tmp], { encoding: 'utf8' })).total,
    43,
  )
  await server('bun')
  const { outputFiles } = await build({
    entryPoints: ['tools/bench-worker.ts'],
    bundle: true,
    write: false,
    format: 'esm',
  })
  for (const mode of ['R2', 'D1']) {
    const auth = randomUUID()
    const fetched = []
    const mf = new Miniflare({
      workers: [
        {
          config: {
            name: 'api',
            manifest: {
              mainModule: 'index.js',
              modules: { 'index.js': { type: 'esm', contents: outputFiles[0].text } },
            },
            compatibilityDate: '2026-09-01',
            env: {
              BUCKET: { type: 'r2', name: 'r2' },
              ...(mode === 'D1' ? { DB: { type: 'd1', name: 'db' } } : {}),
              PREFIX: { type: 'text', value: 'v1/' },
              SYNC_MODE: { type: 'text', value: 'worker' },
              AUTH_HASH: { type: 'text', value: createHash('sha256').update(auth).digest('hex') },
            },
          },
          dev: {
            outboundService: {
              type: 'fetcher',
              async handler(request) {
                const file = new URL(request.url).pathname.split('/').at(-1)
                assert(['version.json', 'categories.json'].includes(file))
                fetched.push(file)
                return new Response(await readFile(`${bundle}/${file}`))
              },
            },
          },
        },
      ],
    })
    try {
      const base = (await mf.ready).href
      const headers = { Authorization: auth }
      async function op(path, body) {
        const r = await fetch(base + path, { method: body ? 'POST' : 'GET', body, headers })
        const data = await r.json()
        assert(r.ok, JSON.stringify({ path, data }))
        return data
      }
      await op('init')
      // Exercise native fetch options in workerd before the fixture-driven steps.
      const scheduled = await mf.getWorker('api')
      const tick = await scheduled.scheduled({ cron: '*/5 * * * *' })
      assert.equal(tick.outcome, 'ok')
      assert.deepEqual(fetched, ['version.json', 'version.json', 'categories.json'])
      assert.equal((await op('info')).n, 0)
      const manifest = JSON.parse(await readFile(`${bundle}/version.json`, 'utf8'))
      for (const file of [
        'version.json',
        manifest.categories.path.slice(2),
        ...manifest.sentences.map((r) => r.path.slice(2)),
      ])
        await op(`raw?key=${file}`, await readFile(`${bundle}/${file}`))
      // One step per category, then seal and publish.
      for (let i = 0; i < manifest.sentences.length + 2; i++)
        assert.equal((await op('step')).result, 'applied')
      assert.equal((await op('info')).version, '1.0.1401')
      await suite(`workerd ${mode}`, base, headers, 'cold')
    } finally {
      await mf.dispose()
    }
  }
} finally {
  await rm(tmp, { recursive: true, force: true })
}
