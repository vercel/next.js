import { nextTestSetup } from 'e2e-utils'

// @force-gate start
describe('Custom routes export', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  it('should not show warning for custom routes when not next export', async () => {
    await next.patchFile('next.config.js', (content) =>
      content
        .replace(/__EXTERNAL_PORT__/g, '12345')
        .replace('// REPLACEME', `output: 'export',`)
    )
    const { cliOutput } = await next.build()

    expect(cliOutput).not.toContain(
      `rewrites, redirects, and headers are not applied when exporting your application detected`
    )
  })
})
