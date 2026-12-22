import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { store } from '../../packages/core/store.ts'
import { files } from '../../packages/store-fs/index.ts'
import { s3 } from '../../packages/store-r2/s3.ts'
import { type Source, sync, upstream } from '../../packages/sync/index.ts'

// Shared by the standalone entry point and the legacy local server commands.
export async function runSync(command: string, target: string, input?: string) {
  const env = process.env
  const local = target === '--r2' ? null : await files(target)
  try {
    const s = store(
      local?.backend ??
        s3({
          account: env.R2_ACCOUNT_ID ?? '',
          bucket: env.R2_BUCKET ?? '',
          prefix: env.R2_PREFIX ?? '',
          accessKeyId: env.R2_ACCESS_KEY_ID ?? '',
          secretAccessKey: env.R2_SECRET_ACCESS_KEY ?? '',
          sessionToken: env.R2_SESSION_TOKEN || undefined,
        }),
    )
    const src: Source = input
      ? async (file) => new Uint8Array(await readFile(join(input, file)))
      : upstream
    if (command === 'sync') await sync(s, src)
    else {
      const base = await s.readHead()
      async function apply(action: Parameters<typeof s.commit>[1]) {
        if ((await s.commit(base, action)) !== 'applied')
          throw Error('head changed, inspect status and retry')
      }
      if (command === 'init') await apply({ kind: 'init' })
      else if (command === 'rollback' && base.head?.previous)
        await apply({ kind: 'rollback', target: base.head.previous })
      else if (command === 'resume') await apply({ kind: 'resume' })
      else if (command === 'clear' && input)
        await apply({ kind: 'clear_quarantine', digest: input })
      else if (command !== 'status') throw Error('unknown or unavailable operation')
    }
    const h = (await s.readHead()).head
    console.log(
      JSON.stringify({
        version: h?.active?.version ?? null,
        total: h?.active?.total ?? 0,
        revision: h?.generation ?? null,
        paused: h?.paused ?? false,
        pending: h?.pending?.version ?? null,
      }),
    )
  } finally {
    local?.close()
  }
}
