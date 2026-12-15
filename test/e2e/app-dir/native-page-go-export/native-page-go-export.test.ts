import { nextTestSetup } from 'e2e-utils'

// Static export prerenders Go pages at build time (static segments only;
// dynamic segments still require generateStaticParams). No Go worker is
// needed at runtime. Cache Components export semantics are separate.
// @force-gate turbopack && start && !cacheComponents && !deploy
describe('native-page-go with static export', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  it('exports Go pages to static HTML', async () => {
    await next.patchFile('next.config.ts', (config) =>
      config.replace(
        'experimental:',
        "output: 'export',\n  experimental:"
      )
    )
    const result = await next.build()
    expect(result.exitCode).toBe(0)

    const html = await next.readFile('out/go.html')
    expect(html).toContain('data-tsx-root="layout"')
    expect(html).toContain('data-go-page="root"')
    expect(html).toContain('go-page:root')
  }, 300_000)
})
