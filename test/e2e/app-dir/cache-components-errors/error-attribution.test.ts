import { isNextStart, nextTestSetup } from 'e2e-utils'
import { runCacheComponentsErrorsTests } from './shared.util'
import { registerErrorAttributionTests } from './error-attribution.util'

// These tests run local builds to inspect prerender error diagnostics.
// @force-gate !deploy
describe('Cache Components Errors', () => {
  runCacheComponentsErrorsTests(registerErrorAttributionTests, 'standard')
})

if (isNextStart) {
  describe('Intercepted route prerender error hint', () => {
    const { next } = nextTestSetup({
      files: __dirname + '/fixtures/intercepted-route',
      skipStart: true,
    })

    it.each([{ args: [] }, { args: ['--debug-prerender'] }])(
      'explains how to reproduce the error in dev (build args: $args)',
      async ({ args }) => {
        const { exitCode, cliOutput } = await next.build({ args })

        expect(exitCode).toBe(1)
        expect(cliOutput).toContain('Route "/(.)photo/[id]"')
        expect(cliOutput).toContain('by running `next dev`, then navigate')
        expect(cliOutput).toContain(
          'using a link from a page where the interception applies'
        )
        expect(cliOutput).not.toContain('open "/(.)photo/[id]"')
      }
    )
  })
}
