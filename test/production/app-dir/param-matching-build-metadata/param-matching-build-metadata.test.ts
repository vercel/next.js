import { nextTestSetup } from 'e2e-utils'

describe('param-matching-build-metadata', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  async function buildRoute(route: string) {
    const { exitCode, cliOutput } = await next.build({
      args: ['--debug-build-paths', `app/${route}/page.tsx`],
    })
    expect({ exitCode, cliOutput }).toEqual({
      exitCode: 0,
      cliOutput: expect.any(String),
    })
    return next.readJSON('.next/prerender-manifest.json')
  }

  it.each(['layout-only', 'generated', 'empty-generated', 'overridden'])(
    'records parameter matching used by %s',
    async (route) => {
      const manifest = await buildRoute(`${route}/[slug]`)
      expect(manifest.__private_unstable_hasParamMatching).toBe(true)
    }
  )

  it('does not mark unconfigured dynamic routes', async () => {
    const manifest = await buildRoute('unconfigured/[slug]')
    expect(manifest).not.toHaveProperty('__private_unstable_hasParamMatching')
  })
})
