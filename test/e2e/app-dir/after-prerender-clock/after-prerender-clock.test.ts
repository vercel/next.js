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

// Only `next dev` rerenders the page for background validation.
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
