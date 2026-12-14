import { nextTestSetup } from 'e2e-utils'

// Serves Pages Router and App Router routes whose build output paths differ
// from their route, or could collide with another route's output: routes at
// or below `/index` (`/index` has its entry at `pages/index/index`), and a page
// named `prerender-manifest`.
//
// No dynamic route below `/index` (e.g. `pages/index/[slug]`): with Turbopack
// its entry file is `pages/index/index/[slug].js`, which deployments can't find
// yet.
describe('route-names-index-and-collisions', () => {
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

  // `/collide/prerender-manifest` writes its data file to
  // `pages/collide/prerender-manifest.json`, which must not collide with other
  // build output.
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
