import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { json } from '../packages/core/layout.ts'
import type { Source } from '../packages/sync/index.ts'
export function fixture(name = 'v1.0.0'): Source {
  const load = (file: string) =>
    new Uint8Array(readFileSync('tests/fixtures/bundle/' + name + '/' + file))
  const m = JSON.parse(new TextDecoder().decode(load('version.json')))
  // Only tests may upgrade legacy samples. Never follow unvalidated manifest paths.
  if (m.protocol_version === '1.0.0') {
    m.protocol_version = '1.0.1'
    for (const r of [m.categories, ...m.sentences]) {
      const bytes = load(r.key ? 'sentences/' + r.key + '.json' : 'categories.json')
      r.size = bytes.length
      r.sha256 = createHash('sha256').update(bytes).digest('base64')
    }
  }
  return async (file) => (file === 'version.json' ? json(m) : load(file))
}
