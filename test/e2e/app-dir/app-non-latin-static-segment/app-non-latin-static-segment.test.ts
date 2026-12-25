import { nextTestSetup } from 'e2e-utils'

// Verifies local static generation output under `.next/server/app/` directly.
// @force-gate !deploy
// @force-gate start
describe('app-non-latin-static-segment', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  it('builds a static App Router page with non-Latin-1 path segments without btoa crash', async () => {
    const { exitCode } = await next.build()
    expect(exitCode).toBe(0)
    const html = await next.readFile('.next/server/app/日本語.html')
    expect(html).toContain('こんにちは')
  })
})
