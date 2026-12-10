import { nextTestSetup } from 'e2e-utils'

// With `experimental.minimalMode`, the prerender manifest each route loads
// omits the fields that only `next start` reads. Vercel deployments serve the
// build in minimal mode. `next start` refuses to serve such a build (see
// `test/production/app-dir/minimal-mode-prerender-manifest`), and other
// deployment hosts may serve it outside of minimal mode. `next dev` doesn't
// use the per-route manifests.
// @force-gate dev || vercel
describe('minimal-mode-prerender-manifest', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  async function expectText(pathname: string, text: string) {
    const res = await next.fetch(pathname)
    expect(res.status).toBe(200)
    expect(await res.text()).toContain(text)
  }

  it('serves a static App Router page', async () => {
    await expectText('/', 'hello world')
  })

  it.each(['known', 'unlisted'])(
    'serves the App Router dynamic route for %s',
    async (slug) => {
      const $ = await next.render$(`/products/${slug}`)
      expect($('#slug').text()).toBe(slug)
    }
  )

  it('serves an App Router route handler', async () => {
    const res = await next.fetch('/handler')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('route handler')
  })

  it('serves a Pages Router ISR page', async () => {
    const $ = await next.render$('/gsp')
    expect($('#value').text()).toBe('gsp')
  })

  it.each(['first', 'unlisted'])(
    'serves the Pages Router dynamic route for %s',
    async (id) => {
      const $ = await next.render$(`/posts/${id}`)
      expect($('#post').text()).toBe(id)
    }
  )
})
