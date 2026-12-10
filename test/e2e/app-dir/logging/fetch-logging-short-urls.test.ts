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

  describe('with fetches default logging', () => {
    beforeAll(async () => {
      const config = await next.readFile('next.config.js')
      await next.patchFile(
        'next.config.js',
        config.replace('fullUrl: true', 'fullUrl: false')
      )
      await next.start()
    })

    registerFetchLoggingTests({
      next,
      isNextDev,
      withFetchesLogging: true,
    })
  })
})
