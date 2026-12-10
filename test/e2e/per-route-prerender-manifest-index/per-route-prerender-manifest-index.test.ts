import { nextTestSetup } from 'e2e-utils'

// Each route reads its own prerender manifest. Its file is named after the
// route's entry leaf: `page_prerender-manifest.json` for Pages Router routes
// and app pages, `route_prerender-manifest.json` for app route handlers. The
// directory is named after `normalizePagePath(route)` for Pages Router routes,
// which differs from the route at or below `/index`, e.g. `/index` ->
// `pages/index/index/`.
//
// No dynamic route below `/index` (e.g. `pages/index/[slug]`): with Turbopack
// its entry file is `pages/index/index/[slug].js`, which deployments can't find
// yet.
describe('per-route-prerender-manifest-index', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  async function expectPage(pathname: string, text: string) {
    const res = await next.fetch(pathname)
    expect(res.status).toBe(200)
    expect(await res.text()).toContain(text)
  }

  it('serves /', async () => {
    await expectPage('/', 'root page')
  })

  it('serves /blog', async () => {
    await expectPage('/blog', 'blog index page')
  })

  it('serves an app page', async () => {
    await expectPage('/app-page', 'app page')
  })

  it('serves an app route handler', async () => {
    const res = await next.fetch('/app-handler')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('app handler')
  })

  it('serves a Pages Router API route', async () => {
    const res = await next.fetch('/api/manifest-api')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ route: 'pages api' })
  })

  // A route's prerender manifest must not share a path with another route's
  // output: `/collide/prerender-manifest` writes its data file to
  // `pages/collide/prerender-manifest.json`.
  it('serves the data of a page named like a prerender manifest', async () => {
    const res = await next.fetch(
      `/_next/data/${next.buildId}/collide/prerender-manifest.json`
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      pageProps: { slug: 'prerender-manifest' },
      __N_SSG: true,
    })
  })

  // TODO(deploy-test-completion): Re-enable these on Vercel deployments.
  // Pages-router `/index` route resolution differs in Vercel's deploy
  // infrastructure (`/index` serves `/`, `/index/foo` 404s), like in
  // `test/e2e/route-index` and `test/e2e/index-index`. Other deployment hosts
  // still run them.
  // @force-gate !vercel
  describe('routes at or below /index', () => {
    it('serves /index', async () => {
      await expectPage('/index', 'index index page')
    })

    it('serves /index/foo', async () => {
      await expectPage('/index/foo', 'index foo page')
    })
  })
})
