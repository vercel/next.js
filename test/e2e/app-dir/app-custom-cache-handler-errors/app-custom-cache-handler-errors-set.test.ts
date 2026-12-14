import { nextTestSetup } from 'e2e-utils'
import { hasErrorToast, retry, waitForNoRedbox } from 'next-test-utils'
import stripAnsi from 'strip-ansi'
import escapeStringRegexp from 'escape-string-regexp'
import { normalizeCacheHandlerPaths } from '../app-custom-cache-handler-errors-test-utils'

// TODO(deploy-test-completion): Re-enable this suite in deploy mode.
// It likely asserts local CLI or runtime output that deploy tests do not expose.
// @force-gate !deploy
describe('app-custom-cache-handler-errors - set throws', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
    env: { CACHE_HANDLER_THROW_ON: 'set' },
  })

  it('logs the cache write error without failing the render', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/?input=x')

    expect(await browser.elementByCss('p').text()).toBe(
      'cached data for input: x'
    )

    if (isNextDev) {
      await waitForNoRedbox(browser)
      expect(await hasErrorToast(browser)).toBe(false)
    }

    const errorBlock =
      'Error: CustomCacheHandler.set failed' +
      '\n    at Object.set (throwing-cache-handler.js:50:13)'

    await retry(async () => {
      expect(
        normalizeCacheHandlerPaths(stripAnsi(next.cliOutput.slice(outputIndex)))
      ).toContain(errorBlock)
    })

    const cliOutput = normalizeCacheHandlerPaths(
      stripAnsi(next.cliOutput.slice(outputIndex))
    )
    expect(cliOutput).not.toContain('unhandledRejection')
    expect(cliOutput).toIncludeRepeated(escapeStringRegexp(errorBlock), 1)
  })
})
