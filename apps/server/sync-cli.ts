import { runSync } from './sync.ts'

const [command, target, input, ...extra] = process.argv.slice(2)
if (
  !command ||
  !target ||
  extra.length ||
  (target.startsWith('-') && target !== '--r2') ||
  (input && !['sync', 'clear'].includes(command))
) {
  throw Error(
    'usage: sync-cli.ts <init|sync|status|rollback|resume|clear> <directory|--r2> [input directory or digest]',
  )
}
await runSync(command, target, input)
