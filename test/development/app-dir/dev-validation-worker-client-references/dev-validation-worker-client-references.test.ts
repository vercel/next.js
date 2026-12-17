import { nextTestSetup } from 'e2e-utils'
import { getDevCliValidationOutput } from 'e2e-utils/instant-validation'
import { waitForNoErrorToast } from 'next-test-utils'

// The validation worker is currently only supported with Turbopack.
// @force-gate turbopack
describe('dev-validation-worker-client-references', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    env: { NEXT_TEST_LOG_VALIDATION: '1' },
  })

  // Start a fresh worker for each route. Updates from compiling a later route
  // can otherwise register its proxy in the worker before validation starts.
  beforeEach(async () => {
    await next.start()
  })
  afterEach(async () => {
    await next.stop()
  })

  it.each(['/async-import', '/nested-import'])(
    'validates a dynamically imported client component at %s',
    async (pathname) => {
      const outputIndex = next.cliOutput.length
      const browser = await next.browser(pathname)
      expect(await browser.elementByCss('#client').text()).toBe(
        'Hello from client'
      )

      // The worker must validate the transported Flight without executing the
      // server component's dynamic imports again.
      expect(
        await getDevCliValidationOutput(await browser.url(), () =>
          next.cliOutput.slice(outputIndex)
        )
      ).toBe('')
      await waitForNoErrorToast(browser)
    }
  )
})
