import { nextTestSetup } from 'e2e-utils'

type RouteManifest = {
  routes: Record<string, Record<string, unknown>>
  dynamicRoutes: Record<string, Record<string, unknown>>
}

// Builds the same fixture with an adapter that doesn't declare the
// `minimalModeOnly` capability. This inspects the build output, which a
// deployment doesn't expose.
describe('minimal-mode-prerender-manifest without the capability', () => {
  const { next, skipped } = nextTestSetup({
    files: __dirname,
    skipDeployment: true,
    env: {
      NEXT_TEST_MINIMAL_MODE_ONLY: '0',
    },
  })

  if (skipped) return

  it('keeps the fields only `next start` reads in the per-route manifests', async () => {
    const gsp: RouteManifest = await next.readJSON(
      '.next/server/manifests/pages/gsp/page_prerender-manifest.json'
    )
    expect(gsp.routes['/gsp']).toMatchObject({
      initialRevalidateSeconds: 60,
      compute: expect.any(String),
      response: expect.any(String),
    })

    const posts: RouteManifest = await next.readJSON(
      '.next/server/manifests/pages/posts/[id]/page_prerender-manifest.json'
    )
    expect(posts.routes['/posts/first']).toMatchObject({
      initialRevalidateSeconds: 60,
    })
    expect(posts.dynamicRoutes['/posts/[id]']).toMatchObject({
      compute: expect.any(String),
      response: expect.any(String),
    })
  })

  it('serves the build with next start', async () => {
    const res = await next.fetch('/gsp')
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('gsp')
  })
})
