import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { build } from 'esbuild'
import { Miniflare } from 'miniflare'
import { manifest } from '../packages/sync/index.ts'

const dir = process.argv.slice(2).find((arg) => arg !== '--d1') ?? '.data/full'
const useD1 = process.argv.includes('--d1')
const auth = randomUUID()
const { outputFiles } = await build({
  entryPoints: ['tools/bench-worker.ts'],
  bundle: true,
  write: false,
  format: 'esm',
  minify: true,
})
const mf = new Miniflare({
  host: '127.0.0.1',
  inspectorPort: 0,
  inspectorHost: '127.0.0.1',
  workers: [
    {
      config: {
        name: 'local-heap',
        manifest: {
          mainModule: 'index.js',
          modules: { 'index.js': { type: 'esm', contents: outputFiles[0].text } },
        },
        compatibilityDate: '2026-09-01',
        env: {
          BUCKET: { type: 'r2', name: 'local-r2' },
          ...(useD1 ? { DB: { type: 'd1', name: 'local-db' } } : {}),
          AUTH_HASH: { type: 'text', value: createHash('sha256').update(auth).digest('hex') },
        },
      },
    },
  ],
})
let ws
try {
  const base = (await mf.ready).href
  const endpoint = await mf.getInspectorURL()
  endpoint.protocol = 'http:'
  const targets = await (await fetch(new URL('/json/list', endpoint))).json()
  const target = targets.find((t) => t.title.endsWith('core:user:local-heap'))
  assert(target)
  ws = new WebSocket(target.webSocketDebuggerUrl)
  await once(ws, 'open', { signal: AbortSignal.timeout(5000) })
  let id = 0
  async function sample() {
    const message = once(ws, 'message', { signal: AbortSignal.timeout(5000) })
    ws.send(JSON.stringify({ id: ++id, method: 'Runtime.getHeapUsage' }))
    const [response] = await message
    const { result, error } = JSON.parse(response.data)
    assert(!error, error?.message)
    return result
  }
  async function call(path, body) {
    const r = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      body,
      headers: { Authorization: auth },
    })
    assert.equal(r.status, 200, path)
    return r.json()
  }
  const version = new Uint8Array(await readFile(`${dir}/version.json`))
  const { items, m } = manifest(version)
  await call('init')
  for (const file of [
    'version.json',
    'categories.json',
    ...items.map((x) => `sentences/${x.key}.json`),
  ]) {
    await call(`raw?key=${file}`, await readFile(`${dir}/${file}`))
  }
  let stepIndex = -1
  const d = items.findIndex((item) => item.key === 'd')
  async function measure(phase, fn) {
    let dPeak = 0,
      dSamples = 0
    let done = false,
      peak = 0,
      count = 0,
      maxUsed = 0,
      maxBacking = 0
    async function monitor() {
      do {
        const { usedSize, backingStorageSize, embedderHeapUsedSize } = await sample()
        assert([usedSize, backingStorageSize, embedderHeapUsedSize].every(Number.isFinite))
        maxUsed = Math.max(maxUsed, usedSize)
        maxBacking = Math.max(maxBacking, backingStorageSize)
        // Same sample only. This proxy excludes process overhead and can miss short spikes.
        const bytes = usedSize + backingStorageSize + embedderHeapUsedSize
        peak = Math.max(peak, bytes)
        if (phase === 'sync' && d >= 0 && stepIndex === 2 * d + 2) {
          dPeak = Math.max(dPeak, bytes)
          dSamples++
        }
        count++
      } while (!done)
    }
    await Promise.all([
      fn().finally(() => {
        done = true
      }),
      monitor(),
    ])
    console.log({ phase, count, maxUsed, maxBacking, peak })
    if (dSamples) console.log({ dPeak, dSamples })
  }
  console.log({ store: useD1 ? 'D1' : 'R2', version: m.bundle_version, baseline: await sample() })
  await measure('sync', async () => {
    for (stepIndex = 0; stepIndex < 2 * items.length + 3; stepIndex++)
      assert.equal((await call('step-split')).result, 'applied')
    assert.equal((await call('info')).version, m.bundle_version)
  })
  await measure('reads', async () => {
    for (let i = 0; i < 16; i++)
      await Promise.all(items.map((item) => call(`warm?c=${item.key}&max_length=1000`)))
  })
} finally {
  ws?.close()
  await mf.dispose()
}
