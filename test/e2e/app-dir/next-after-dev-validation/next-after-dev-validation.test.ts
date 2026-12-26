import { nextTestSetup } from 'e2e-utils'
import { waitForValidation } from 'e2e-utils/instant-validation'
import { retry, waitForNoErrorToast, waitForNoRedbox } from 'next-test-utils'

const CALLBACK_LOG = '[next-after-dev-validation] after callback ran'

// Count whole log lines only: a code frame in an error message may quote the
// `console.log` source line.
function countCallbackRuns(output: string): number {
  return output.split('\n').filter((line) => line.trim() === CALLBACK_LOG)
    .length
}

// Only `next dev` rerenders the page for background validation.
// @force-gate dev
describe('after() in validation renders', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: {
      NEXT_TEST_LOG_VALIDATION: '1',
    },
  })

  it('does not run callbacks scheduled by the validation render', async () => {
    for (let i = 0; i < 2; i++) {
      const outputIndex = next.cliOutput.length
      const getOutput = () => next.cliOutput.slice(outputIndex)

      const { browser, response } = await next.browserWithResponse('/')
      expect(response.status()).toBe(200)
      expect(await browser.elementByCss('p#content').text()).toBe(
        'Fallback rendered.'
      )

      await waitForValidation('/', getOutput)
      await waitForNoErrorToast(browser, { waitInMs: 500 })
      await waitForNoRedbox(browser, { waitInMs: 0 })

      await retry(() => {
        expect(countCallbackRuns(getOutput())).toBe(1)
      })
    }
  })
})
