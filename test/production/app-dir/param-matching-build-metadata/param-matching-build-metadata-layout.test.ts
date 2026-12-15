import { nextTestSetup } from 'e2e-utils'
import { buildRoute } from '../param-matching-build-metadata-utils'

describe('param-matching-build-metadata', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  const route = 'layout-only/[slug]'
  let initialManifest: Awaited<ReturnType<typeof buildRoute>>
  beforeAll(async () => {
    initialManifest = await buildRoute(next, route)
  })

  it('records parameter matching used by layout-only', () => {
    expect(initialManifest.__private_unstable_hasParamMatching).toBe(true)
  })

  it('clears the marker when the last matching export is removed', async () => {
    expect(initialManifest.__private_unstable_hasParamMatching).toBe(true)

    await next.patchFile(
      `app/${route}/layout.tsx`,
      (content) =>
        content.replace(
          "export const unstable_paramMatching = { slug: 'fallback' } as const\n",
          ''
        ),
      async () => {
        const manifest = await buildRoute(next, route)
        expect(manifest).not.toHaveProperty(
          '__private_unstable_hasParamMatching'
        )
      }
    )
  })
})
