import { nextTestSetup } from 'e2e-utils'

// Each route reads its own prerender manifest, in a directory named after
// `normalizePagePath(route)`. Pages Router routes at or below `/index` are where
// that name differs from the route, e.g. `/index` -> `pages/index/index/`.
//
// No dynamic route below `/index` (e.g. `pages/index/[slug]`): with Turbopack
// its entry file is `pages/index/index/[slug].js`, which deployments can't find
// yet.
describe('per-route-prerender-manifest-index', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it.each([
    ['/', 'root page'],
    ['/index', 'index index page'],
    ['/index/foo', 'index foo page'],
    ['/blog', 'blog index page'],
  ])('serves %s', async (pathname, text) => {
    const res = await next.fetch(pathname)
    expect(res.status).toBe(200)
    expect(await res.text()).toContain(text)
  })
})
