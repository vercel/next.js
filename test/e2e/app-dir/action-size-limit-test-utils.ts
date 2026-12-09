import { FileRef, nextTestSetup } from 'e2e-utils'
import { join } from 'path'
import stripAnsi from 'strip-ansi'

export function setupActionSizeLimitTests(fixturesDir: string) {
  const { next, isNextDev, isNextStart, isNextDeploy } = nextTestSetup({
    files: fixturesDir,
    overrideFiles: process.env.TEST_NODE_MIDDLEWARE
      ? {
          'middleware.js': new FileRef(join(fixturesDir, 'middleware-node.js')),
        }
      : {},
    skipStart: true,
    dependencies: {
      nanoid: '4.0.1',
      'server-only': 'latest',
    },
  })
  const logs: string[] = []

  beforeAll(() => {
    const onLog = (log: string) => {
      logs.push(stripAnsi(log.trim()))
    }

    next.on('stdout', onLog)
    next.on('stderr', onLog)
  })

  afterEach(async () => {
    logs.length = 0

    await next.stop()
  })

  return { next, isNextDev, isNextStart, isNextDeploy, logs }
}
