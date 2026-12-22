import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import * as v from 'valibot'
import { check, json, parse } from '../packages/core/layout.ts'
import { validKey } from '../packages/core/schema.ts'
import type { Source } from '../packages/sync/index.ts'
export function fixture(name = 'v1.0.0'): Source {
  const load = (file: string) =>
    new Uint8Array(readFileSync(`tests/fixtures/bundle/${name}/${file}`))
  const m = parse(load('version.json'))
  check(v.is(v.object({ protocol_version: v.string() }), m))
  // Only tests may upgrade legacy samples. Never follow unvalidated manifest paths.
  if (m.protocol_version === '1.0.0') {
    check(
      v.is(
        v.object({ categories: v.object({}), sentences: v.array(v.object({ key: v.string() })) }),
        m,
      ),
    )
    m.protocol_version = '1.0.1'
    for (const r of [m.categories, ...m.sentences]) {
      const key = 'key' in r ? r.key : null
      check(key === null || validKey(key))
      const bytes = load(key ? `sentences/${key}.json` : 'categories.json')
      Object.assign(r, {
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('base64'),
      })
    }
  }
  return async (file) => (file === 'version.json' ? json(m) : load(file))
}
