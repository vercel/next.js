import { command, DEFAULT_FILES, resolveNextTgzFilename } from '../utils'

export const yarnProjectFiles = [...DEFAULT_FILES, 'yarn.lock']

export async function prepareYarnTest() {
  const nextTgzFilename = resolveNextTgzFilename()

  await command('yarn', ['--version'])
    // install yarn if not available
    .catch(() => command('corepack', ['prepare', '--activate', 'yarn@1.22.19']))
    .catch(() => command('npm', ['i', '-g', 'yarn']))

  return nextTgzFilename
}
