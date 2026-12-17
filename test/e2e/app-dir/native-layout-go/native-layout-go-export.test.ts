import { nextTestSetup } from 'e2e-utils'

// Static export prerenders the Go layout at build time; no Go worker is
// needed at runtime. Cache Components export semantics are separate.
// @force-gate turbopack && start && !cacheComponents && !deploy
describe('native-layout-go with static export', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  it('exports the Go layout shell to static HTML', async () => {
    await next.patchFile('next.config.ts', (config) =>
      config.replace('experimental:', "output: 'export',\n  experimental:")
    )
    const result = await next.build()
    expect(result.exitCode).toBe(0)

    const html = await next.readFile('out/index.html')
    expect(html).toContain('data-go-layout')
    expect(html).toContain('TS Page')
  }, 300_000)
})
