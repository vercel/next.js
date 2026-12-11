import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// A SharedWorker that constructs itself is not supported by Turbopack: its
// chunk group is self-contained (so every creator reaches the same instance),
// so the cycle can't be pruned like it is for dedicated workers. Turbopack must
// report an error instead of hanging. Webpack doesn't check this.
// @force-gate turbopack
describe('SharedWorker cycles', () => {
  const { next, isNextDev, skipped } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  if (skipped) {
    return
  }

  if (isNextDev) {
    it('reports an error in dev', async () => {
      await next.start()
      await next.browser('/')
      await retry(async () => {
        expect(next.cliOutput).toContain(
          'SharedWorker cycles are not supported'
        )
      })
    })
  } else {
    // In deploy mode, `next.start()` deploys and builds remotely, which takes
    // longer than the default timeout.
    it('fails the build with an error instead of hanging', async () => {
      await expect(next.start()).rejects.toThrow()
      expect(next.cliOutput).toContain('SharedWorker cycles are not supported')
    }, 240_000)
  }
})
