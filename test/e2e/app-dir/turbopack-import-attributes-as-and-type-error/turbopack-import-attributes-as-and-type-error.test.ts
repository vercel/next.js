import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

const errorTitle = "turbopackAs and turbopackModuleType can't be combined"

// The `turbopackAs` and `turbopackModuleType` import attributes are
// Turbopack-specific; webpack ignores them.
// @force-gate turbopack
describe('turbopack-import-attributes-as-and-type-error', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
    skipStart: !isNextDevMode(),
  })

  if (isNextDev) {
    it('should report an error for turbopackAs with turbopackModuleType', async () => {
      const outputIndex = next.cliOutput.length
      const res = await next.fetch('/')
      expect(res.status).toBe(500)
      await retry(() => {
        expect(next.cliOutput.slice(outputIndex)).toContain(errorTitle)
      })
    })

    it('should report an error for turbopackAs with turbopackModuleType and turbopackLoader', async () => {
      const outputIndex = next.cliOutput.length
      const res = await next.fetch('/loader')
      expect(res.status).toBe(500)
      await retry(() => {
        expect(next.cliOutput.slice(outputIndex)).toContain(errorTitle)
      })
    })
  } else {
    it('should fail the build for turbopackAs with turbopackModuleType', async () => {
      await expect(next.start()).rejects.toThrow()
      expect(next.cliOutput).toContain(errorTitle)
      expect(next.cliOutput).toContain('./app/page.tsx')
      expect(next.cliOutput).toContain('./app/loader/page.tsx')
    }, 240_000) // Includes the build/deployment, which can exceed the default 60s.
  }
})

function isNextDevMode() {
  return process.env.NEXT_TEST_MODE === 'dev'
}
