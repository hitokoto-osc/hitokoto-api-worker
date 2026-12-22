import { readFile } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import { build, hash } from '../packages/core/layout.ts'
import { rows } from '../packages/sync/index.ts'

const input = new Uint8Array(await readFile('.data/full/sentences/d.json'))
const id = { key: 'd', source: await hash(input) }
const baseline = process.resourceUsage().maxRSS
const start = process.cpuUsage()
const part = await build(id, rows(id, input))
const cpu = process.cpuUsage(start)
const high = process.resourceUsage().maxRSS
console.log({
  records: part.ref.count,
  bytes: part.body.length,
  blocks: part.blocks.length,
  localCpuMs: (cpu.user + cpu.system) / 1000,
  processPeakKiB: high,
  peakGrowthKiB: high - baseline,
})
for (const file of ['dist/worker.js', 'dist/bench.js']) {
  const body = await readFile(file)
  console.log({
    file,
    bytes: body.length,
    gzip: gzipSync(body).length,
    sha: await hash(new Uint8Array(body)),
  })
}
