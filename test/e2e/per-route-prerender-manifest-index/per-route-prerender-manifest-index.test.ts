import { nextTestSetup } from 'e2e-utils'

// Each route reads its own prerender manifest, in a directory named after
// `normalizePagePath(route)`. Pages Router routes at or below `/index` are where
// that name differs from the route, e.g. `/index` -> `pages/index/index/`.
describe('per-route-prerender-manifest-index', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it.each([
    ['/', 'root page'],
    ['/index', 'index index page'],
    ['/index/foo', 'index foo page'],
    ['/index/a', 'index slug a'],
    // Not prerendered: rendered on demand with `fallback: 'blocking'`.
    ['/index/b', 'index slug b'],
    ['/blog', 'blog index page'],
  ])('serves %s', async (pathname, text) => {
    const res = await next.fetch(pathname)
    expect(res.status).toBe(200)
    expect(await res.text()).toContain(text)
  })
})
