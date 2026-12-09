import path from 'path'
import { nextTestSetup } from 'e2e-utils'

export function setupDebugBuildPaths(
  fixture: 'default' | 'src-dir' | 'with-compile-error' | 'with-type-error'
) {
  return nextTestSetup({
    files: path.join(__dirname, 'fixtures', fixture),
    skipStart: true,
    env: {
      __NEXT_PRIVATE_DETERMINISTIC_BUILD_OUTPUT: '1',
    },
  })
}

export function getTreeView(cliOutput: string): string {
  let foundStart = false
  const lines: string[] = []

  for (const line of cliOutput.split('\n')) {
    foundStart ||= line.startsWith('Route ')

    if (foundStart) {
      lines.push(line)
    }

    if (line.startsWith('└')) {
      foundStart = false
    }
  }

  return lines.join('\n').trim()
}
