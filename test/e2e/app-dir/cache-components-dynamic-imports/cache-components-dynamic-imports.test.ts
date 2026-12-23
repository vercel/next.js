import * as path from 'path'
import { isNextDev, nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { registerBundledAsyncImportTests } from './cache-components-dynamic-imports.util'

describe('async imports in cacheComponents', () => {
  // Keep one fixture build or deployment for the bundled tests outside dev.
  registerBundledAsyncImportTests(
    isNextDev ? 'client-and-route-handler' : undefined
  )
})

// This block intentionally exercises a failed build, so there is no deployment to test.
// @force-gate !deploy
describe('async imports in cacheComponents - external packages', () => {
  const { next, isNextStart } = nextTestSetup({
    files: path.join(__dirname, 'external'),
    skipStart: true,
  })

  // This is currently expected to fail because we can only track `import()` in bundled code,
  // and packages marked as external aren't bundled.
  it('does not instrument import() in external packages', async () => {
    const expectedError =
      'https://nextjs.org/docs/messages/blocking-prerender-dynamic'
    if (isNextStart) {
      // in prod, we fail during the build
      await expect(() => next.start()).rejects.toThrow()
      expect(next.cliOutput).toContain(expectedError)
    } else {
      // in dev, we fail when visiting the page
      await next.start()
      await next.browser('/')
      await retry(() => expect(next.cliOutput).toContain(expectedError))
    }
  })
})
