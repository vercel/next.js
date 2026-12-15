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

  it('clears the marker when the last matching export is removed', async () => {
    const route = 'layout-only/[slug]'
    expect((await buildRoute(route)).__private_unstable_hasParamMatching).toBe(
      true
    )

    await next.patchFile(
      `app/${route}/layout.tsx`,
      (content) =>
        content.replace(
          "export const unstable_paramMatching = { slug: 'fallback' } as const\n",
          ''
        ),
      async () => {
        const manifest = await buildRoute(route)
        expect(manifest).not.toHaveProperty(
          '__private_unstable_hasParamMatching'
        )
      }
    )
  })
})
