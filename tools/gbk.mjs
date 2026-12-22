import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

const input = readFileSync(process.argv[2])
if (
  createHash('sha256').update(input).digest('hex') !==
  '746b3c55f1a8ec4b90b451f384437a17fd37cd51cd668456a28071a758d10784'
)
  throw Error('unexpected index')
const out = Buffer.alloc(65536 * 2)
for (const [, pointer, code] of input.toString().matchAll(/^\s*(\d+)\s+0x([0-9A-Fa-f]+)/gm)) {
  const offset = Number.parseInt(code, 16) * 2
  const p = Number(pointer),
    tail = p % 190
  if (!out.readUInt16LE(offset))
    out.writeUInt16LE((129 + Math.floor(p / 190)) * 256 + tail + (tail < 63 ? 64 : 65), offset)
}
out.writeUInt16LE(128, 0x20ac * 2)
out.writeUInt16LE(0, 0xe5e5 * 2)
writeFileSync('packages/http/gbk-data.ts', "export default '" + out.toString('base64') + "'\n")
