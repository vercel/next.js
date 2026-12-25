import { nextTestSetup } from 'e2e-utils'

describe('not-found-without-root-layout', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  it('warns during build when root app/not-found exists without a root app/layout', async () => {
    const { exitCode, cliOutput } = await next.build()
    expect(exitCode).toBe(0)
    expect(cliOutput).toContain('without a root layout')
    expect(cliOutput).toContain('global-not-found.tsx')
  })
})
