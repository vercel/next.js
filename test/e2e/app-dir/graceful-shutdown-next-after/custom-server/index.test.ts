import { isNextDev, nextTestSetup } from 'e2e-utils'
import { join } from 'node:path'
import { retry } from 'next-test-utils'
import { parseTraceFile } from '../../../../lib/parse-trace-file'

// These tests send SIGINT/SIGTERM to server.mjs and check that after() finishes.
// Deploy mode does not launch this custom server or give the test runner control
// over the deployed process's shutdown.
// @force-gate !deploy
describe('after during server shutdown - custom server', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    startCommand: 'node server.mjs',
    serverReadyPattern: /Custom server started/,
    forcedPort: 'random',
    skipStart: true,
    env: {
      NODE_ENV: isNextDev ? 'development' : 'production',
      DEBUG: '1',
    },
  })

  beforeEach(async () => {
    await next.start()
  })

  afterEach(async () => {
    // if the test didn't manage to kill next, we should do it ourselves
    await next.stop()
  }, 10_000)

  // unlike the above test for `next dev`, NextCustomServer has no logic that'd cause it to skip cleanups in dev mode,
  // so this is the same in both modes
  it.each(['SIGINT', 'SIGTERM'] as const)(
    'waits for after callbacks when the server receives %s',
    async (signal) => {
      await next.render('/')
      await retry(async () => {
        expect(next.cliOutput).toInclude('[after] starting sleep')
      })
      await next.stop(signal)
      expect(next.cliOutput).toInclude('[after] finished sleep')

      if (isNextDev) {
        // The response closes after compilation; its span must be persisted by
        // the custom server's close() even if no subsequent build occurs.
        const { eventsByName } = parseTraceFile(
          join(next.testDir, '.next/dev/trace')
        )
        expect(eventsByName.get('render-path')).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              tags: expect.objectContaining({ path: '/' }),
            }),
          ])
        )
      }
    }
  )
})
