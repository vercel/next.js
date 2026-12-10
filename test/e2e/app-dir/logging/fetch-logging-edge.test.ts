import { nextTestSetup } from 'e2e-utils'
import { registerFetchLoggingTests } from '../fetch-logging-test-utils'

// TODO(deploy-test-completion): Re-enable this suite in deploy mode.
// It likely asserts local CLI or runtime output that deploy tests do not expose.
// @force-gate !deploy
describe('app-dir - logging', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  describe('with verbose logging for edge runtime', () => {
    beforeAll(async () => {
      const layoutContent = await next.readFile('app/layout.js')
      await next.patchFile(
        'app/layout.js',
        layoutContent + `\nexport const runtime = 'edge'`
      )
      await next.start()
    })

    registerFetchLoggingTests({
      next,
      isNextDev,
      withFetchesLogging: true,
      withFullUrlFetches: true,
    })
  })

  describe('with default logging', () => {
    beforeAll(async () => {
      await next.stop()
      await next.deleteFile('next.config.js')
      await next.start()
    })

    registerFetchLoggingTests({
      next,
      isNextDev,
      withFetchesLogging: false,
    })
  })
})
