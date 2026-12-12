import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { join } from 'node:path'

import loadConfig from '../server/config'
import { PHASE_DEVELOPMENT_SERVER } from '../shared/lib/constants'

export async function nextGraph(
  lens: string,
  target: string | undefined,
  json: boolean
) {
  const dir = process.cwd()
  const config = await loadConfig(PHASE_DEVELOPMENT_SERVER, dir, {
    silent: true,
  })
  if (!config.experimental.routeGraph) {
    console.error(
      'Enable experimental.routeGraph in next.config to use next graph.'
    )
    process.exitCode = 1
    return
  }

  const projectRequire = createRequire(join(dir, 'package.json'))
  let entry: string
  try {
    entry = projectRequire.resolve('@vercel/turbograph-query/cli')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') {
      throw error
    }
    console.error(
      'next graph requires @vercel/turbograph-query in the project.'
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
