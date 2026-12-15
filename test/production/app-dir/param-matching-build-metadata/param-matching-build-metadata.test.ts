import { nextTestSetup } from 'e2e-utils'
import { buildRoute } from '../param-matching-build-metadata-utils'

describe('param-matching-build-metadata', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  it.each(['generated', 'empty-generated', 'overridden'])(
    'records parameter matching used by %s',
    async (route) => {
      const manifest = await buildRoute(next, `${route}/[slug]`)
      expect(manifest.__private_unstable_hasParamMatching).toBe(true)
    }
  )

  it('does not mark unconfigured dynamic routes', async () => {
    const manifest = await buildRoute(next, 'unconfigured/[slug]')
    expect(manifest).not.toHaveProperty('__private_unstable_hasParamMatching')
  })
})
