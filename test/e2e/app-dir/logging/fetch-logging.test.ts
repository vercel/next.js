import stripAnsi from 'strip-ansi'
import { retry } from 'next-test-utils'
import { nextTestSetup } from 'e2e-utils'
import { registerFetchLoggingTests } from '../fetch-logging-test-utils'

// TODO(deploy-test-completion): Re-enable this suite in deploy mode.
// It likely asserts local CLI or runtime output that deploy tests do not expose.
// @force-gate !deploy
describe('app-dir - fetch logging', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
  })

  isNextDev &&
    it('should not log requests for HMR refreshes', async () => {
      const browser = await next.browser('/fetch-no-store')

      let headline = await browser.waitForElementByCss('h1').text()
      expect(headline).toBe('Hello World!')
      const outputIndex = next.cliOutput.length

      await next.patchFile(
        'app/fetch-no-store/page.js',
        (content) => content.replace('Hello World!', 'Hello Test!'),
        async () => {
          await retry(async () => {
            headline = await browser.waitForElementByCss('h1').text()
            expect(headline).toBe('Hello Test!')
            const logs = stripAnsi(next.cliOutput.slice(outputIndex))
            expect(logs).toInclude(' GET /fetch-no-store')
            expect(logs).not.toInclude(` │ GET `)
            // TODO: remove custom duration in case we increase the default.
          }, 5000)
        }
      )
    })

  // TODO: remove when there is a test for isNextDev === false
  it('placeholder to satisfy at least one test when isNextDev is false', async () => {
    expect(true).toBe(true)
  })
})

// TODO(deploy-test-completion): Re-enable this suite in deploy mode.
// It likely asserts local CLI or runtime output that deploy tests do not expose.
// @force-gate !deploy
describe('app-dir - logging', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
  })

  describe('with fetches verbose logging', () => {
    registerFetchLoggingTests({
      next,
      isNextDev,
      withFetchesLogging: true,
      withFullUrlFetches: true,
    })
  })
})
