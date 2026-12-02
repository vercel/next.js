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
