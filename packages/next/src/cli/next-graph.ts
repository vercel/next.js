import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { join } from 'node:path'

export function nextGraph(
  lens: string,
  target: string | undefined,
  json: boolean
) {
  const projectRequire = createRequire(join(process.cwd(), 'package.json'))
  let entry: string
  try {
    entry = projectRequire.resolve('@vercel/turbograph-query/cli')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') {
      throw error
    }
    console.error(
      'This experiment requires @vercel/turbograph-query in the project.'
    )
    process.exitCode = 1
    return
  }

  const args = [entry, lens]
  if (target !== undefined) args.push(target)
  if (json) args.push('--json')
  const result = spawnSync(process.execPath, args, { stdio: 'inherit' })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
}
