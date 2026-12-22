import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { init, parse } from 'es-module-lexer'

await init
const allowed = {
  'packages/core': ['valibot'],
  'packages/sync': ['packages/core'],
  'packages/http': ['packages/core', 'hono'],
  'packages/store-r2': ['packages/core', '@cloudflare/workers-types', 'aws4fetch'],
  'packages/store-d1': ['packages/core', '@cloudflare/workers-types'],
  'packages/store-fs': [
    'packages/core',
    'node:fs',
    'node:path',
    'node:timers/promises',
    'node:sqlite',
    'bun:sqlite',
  ],
  'apps/server': [
    'packages/core',
    'packages/http',
    'packages/sync',
    'packages/store-fs',
    'packages/store-r2',
    'node:fs/promises',
    'node:path',
    '@hono/node-server',
  ],
  'apps/worker': [
    'packages/core',
    'packages/http',
    'packages/sync',
    'packages/store-d1',
    'packages/store-r2',
    '@cloudflare/workers-types',
  ],
}
const unit = (file) => file.split('/').slice(0, 2).join('/')
const graph = new Map()
for (const root of ['apps', 'packages']) {
  for (const file of readdirSync(root, { recursive: true })) {
    if (!file.endsWith('.ts')) continue
    const src = posix.join(root, file.replaceAll('\\', '/')),
      owner = unit(src)
    assert.ok(allowed[owner], `Unregistered package: ${owner}`)
    const content = readFileSync(src, 'utf8')
    const edges = []
    for (const token of parse(content)[0]) {
      // The Bun adapter uses a TypeScript assertion on its dynamic import.
      const spec =
        token.n ??
        (content.slice(token.s, token.e) === "'bun:sqlite' as string" ? 'bun:sqlite' : undefined)
      assert.ok(spec, `Nonliteral import in ${src}`)
      const local = spec.startsWith('.')
      const target = local ? posix.join(posix.dirname(src), spec) : spec
      const dependency = local ? unit(target) : target
      assert.ok(
        owner === dependency || allowed[owner].includes(dependency),
        `Forbidden: ${src} -> ${target}`,
      )
      if (local) edges.push(target)
    }
    graph.set(src, edges)
  }
}
const visiting = new Set(),
  done = new Set()
function visit(file) {
  if (done.has(file)) return
  assert.ok(!visiting.has(file), `Cycle through ${file}`)
  assert.ok(graph.has(file), `Missing module: ${file}`)
  visiting.add(file)
  for (const edge of graph.get(file)) visit(edge)
  visiting.delete(file)
  done.add(file)
}
for (const file of graph.keys()) visit(file)
const artifact = readFileSync('dist/worker.js', 'utf8')
assert.doesNotMatch(
  artifact,
  /\b(?:aws4fetch|AWS4-HMAC-SHA256|node:|bun:|Bun\b|@hono\/node-server)/,
)
console.log(`Verified ${done.size} modules and the Worker bundle`)
