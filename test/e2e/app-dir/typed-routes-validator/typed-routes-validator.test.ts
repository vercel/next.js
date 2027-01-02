import execa from 'execa'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// TODO(deploy-test-completion): Re-enable this suite in deploy mode.
// It likely expects a local build failure instead of a successful deployment.
// @force-gate !deploy
describe('typed-routes-validator', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  it('should generate route validation correctly', async () => {
    if (isNextDev) {
      await next.start()
      await next.fetch('/')
    } else {
      await next.build()
    }

    try {
      // Route types are shared by `next dev`, `next build` and `next typegen`.
      // `next dev` generates them in the background.
      await retry(async () => {
        const dts = await next.readFile('.next/types/validator.ts')
        // sanity check that dev generation is working
        expect(dts).toContain('const handler = {} as typeof import(')
      })
    } finally {
      if (isNextDev) {
        await next.stop()
      }
    }
  })

  it('should have passing tsc after the server generated types', async () => {
    if (isNextDev) {
      await next.start()
    } else {
      await next.build()
    }
    try {
      if (isNextDev) {
        // In dev mode, route types are generated asynchronously after the server starts.
        // Might take a few tries before all the relevant types exist.
        await retry(async () => {
          const { stdout, stderr } = await execa('pnpm', ['tsc', '--noEmit'], {
            cwd: next.testDir,
            reject: false,
          })

          expect({ stdout, stderr }).toEqual({
            stdout: '',
            stderr: '',
          })
        })
      } else {
        const { stdout, stderr } = await execa('pnpm', ['tsc', '--noEmit'], {
          cwd: next.testDir,
          reject: false,
        })

        expect({ stdout, stderr }).toEqual({
          stdout: '',
          stderr: '',
        })
      }
    } finally {
      if (isNextDev) {
        await next.stop()
      }
    }
  })
})
