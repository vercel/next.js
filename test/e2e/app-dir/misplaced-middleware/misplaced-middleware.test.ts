import { nextTestSetup, isNextDev } from 'e2e-utils'
import { retry } from 'next-test-utils'

// A Middleware or Proxy file placed inside the routing directories (for
// example `app/middleware.ts`) is silently ignored: only files at the project
// root or in `src` are picked up. Next.js warns about the misplacement
// instead of failing silently, and the file is not applied.
// https://github.com/vercel/next.js/issues/78948
describe('misplaced middleware', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    // Cold dev boots can exceed the 10s default on slow machines.
    startServerTimeout: 60_000,
  })

  it('warns that the misplaced middleware is ignored and does not apply it', async () => {
    if (isNextDev) {
      await next.start()
      try {
        // The warning is logged by the first full route scan after the
        // server is ready, which can take a while on a cold start.
        await retry(() => {
          expect(next.cliOutput).toContain(
            'not in an allowed location and will be ignored'
          )
          expect(next.cliOutput).toContain('./app/middleware.ts')
        }, 60_000)
        const res = await next.fetch('/')
        expect(res.headers.get('x-misplaced-middleware')).toBeNull()
      } finally {
        await next.stop()
      }
    } else {
      await next.build()
      expect(next.cliOutput).toContain(
        'not in an allowed location and will be ignored'
      )
      expect(next.cliOutput).toContain('./app/middleware.ts')
      await next.start()
      try {
        const res = await next.fetch('/')
        expect(res.headers.get('x-misplaced-middleware')).toBeNull()
      } finally {
        await next.stop()
      }
    }
    // This test includes the build, not just runtime assertions.
  }, 240_000)
})
