import { join } from 'node:path'
import { command, DEFAULT_FILES, resolveNextTgzFilename, run } from '../utils'

export const yarnProjectFiles = [...DEFAULT_FILES, 'yarn.lock']

export async function prepareYarnTest() {
  const nextTgzFilename = resolveNextTgzFilename()

  await command('yarn', ['--version'])
    // install yarn if not available
    .catch(() => command('corepack', ['prepare', '--activate', 'yarn@1.22.19']))
    .catch(() => command('npm', ['i', '-g', 'yarn']))

  return nextTgzFilename
}

export function runYarnTest(
  args: string[],
  nextTgzFilename: string,
  options: { cwd: string; env?: Record<string, string> }
) {
  return run(args, nextTgzFilename, {
    ...options,
    env: {
      ...options.env,
      // Yarn Classic's global tarball cache is shared by concurrent installs.
      YARN_CACHE_FOLDER: join(options.cwd, '.yarn-cache'),
      // Give Yarn Classic extra network headroom on loaded CI runners.
      YARN_NETWORK_TIMEOUT: '120000',
    },
  })
}
