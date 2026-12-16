import { nextTestSetup } from 'e2e-utils'
import { waitForValidation } from 'e2e-utils/instant-validation'
import { retry } from 'next-test-utils'

const CALLBACK_LOG = '[after-prerender-clock] after callback ran'

// Count whole log lines only: a code frame in an error message may quote the
// `console.log` source line.
function countCallbackRuns(output: string): number {
  return output.split('\n').filter((line) => line.trim() === CALLBACK_LOG)
    .length
}

// In dev, Cache Components re-renders the page in the background after the
// response has finished, to validate it. `after()` calls in that validation
// render must not reach the request's `AfterContext`: they used to read the
// clock (reported as a `Date.now()` prerender error at the `after()` call
// site), and their callbacks ran a second time.
// This only covers the dev-only background validation, and asserts CLI logs.
// @force-gate dev && !deploy
describe('after-prerender-clock', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: {
      NEXT_TEST_LOG_VALIDATION: '1',
    },
  })

  it('does not report a clock read or rerun the callback when after() is scheduled during dev validation', async () => {
    for (let i = 0; i < 2; i++) {
      const outputIndex = next.cliOutput.length
      const getOutput = () => next.cliOutput.slice(outputIndex)

      const res = await next.fetch('/')
      expect(res.status).toBe(200)
      expect(await res.text()).toContain('Upstream failed; fallback rendered.')

      // Wait for the background validation render to finish, so that any
      // `after()` it scheduled had a chance to run.
      await waitForValidation('/', getOutput)

      await retry(() => {
        expect(countCallbackRuns(getOutput())).toBeGreaterThan(0)
      })

      const output = getOutput()
      expect(countCallbackRuns(output)).toBe(1)
      expect(output).not.toContain('`Date.now()`')
    }
  })
})
