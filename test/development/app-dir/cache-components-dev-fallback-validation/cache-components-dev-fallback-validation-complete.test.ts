import { nextTestSetup, type Playwright } from 'e2e-utils'
import { getDevCliValidationOutput } from 'e2e-utils/instant-validation'
import { waitForNoRedbox } from 'next-test-utils'

describe('Cache Components Fallback Validation', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: { NEXT_TEST_LOG_VALIDATION: '1' },
  })

  async function expectNoValidationErrors(browser: Playwright) {
    expect(
      await getDevCliValidationOutput(await browser.url(), () => next.cliOutput)
    ).not.toContain('Error: Route')
    await waitForNoRedbox(browser)
  }

  it('should not warn about missing Suspense when accessing params if static params are completely known at build time', async () => {
    // when the params are complete we don't expect to see any errors await params regarless of where there
    // are Suspense boundaries.
    const browser = await next.browser(
      '/complete/prerendered/wrapped/prerendered'
    )
    await expectNoValidationErrors(browser)

    await browser.loadPage(`${next.url}/complete/prerendered/wrapped/novel`)
    await expectNoValidationErrors(browser)

    await browser.loadPage(`${next.url}/complete/novel/wrapped/novel`)
    await expectNoValidationErrors(browser)

    await browser.loadPage(
      `${next.url}/complete/prerendered/unwrapped/prerendered`
    )
    await expectNoValidationErrors(browser)

    await browser.loadPage(`${next.url}/complete/prerendered/unwrapped/novel`)
    await expectNoValidationErrors(browser)

    await browser.loadPage(`${next.url}/complete/novel/unwrapped/novel`)
    await expectNoValidationErrors(browser)
  })
})
