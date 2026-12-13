import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { getProjectDir } from '../lib/get-project-dir'

// Resolve the native package directly, including pnpm's nested installation
// under the SDK. Looking up the manifest loads no SDK code.
export function findTurbograph(dir: string): string | undefined {
  const resolve = createRequire(path.join(dir, 'package.json')).resolve
  const paths = [dir]
  try {
    paths.push(
      path.dirname(resolve('@vercel/turbograph/package.json', { paths }))
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND')
      throw error
  }
  try {
    return resolve(
      `@vercel/turbograph-${process.platform}-${process.arch}/bin/turbograph`,
      { paths }
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND')
      throw error
  }
}

export function nextGraph(
  route: string,
  directory: string | undefined,
  json: boolean
) {
  if (!route.startsWith('/') || route.startsWith('//') || /[?#]/.test(route)) {
    throw new Error(
      'Expected a route pathname such as /dashboard or /blog/[slug].'
    )
  }

  const dir = getProjectDir(directory)
  const binary = findTurbograph(dir)
  if (!binary) {
    throw new Error(
      'Install a compatible Turbograph package in this project to run next graph.'
    )
  }

  const args = ['query', 'traps', route]
  if (json) args.push('--json')
  const result = spawnSync(binary, args, { cwd: dir, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.signal)
    throw new Error(`Turbograph stopped with signal ${result.signal}.`)
  return result.status ?? 1
}
