import { nextTestSetup } from 'e2e-utils'

// This variant needs an Edge root layout, unlike the shared app.
// @force-gate !cacheComponents
describe('synthetic not-found config: Edge root layout', () => {
  const { next } = nextTestSetup({
    files: `${__dirname}/fixtures/edge-root-not-found`,
  })

  it('supports a Node-only custom 404 under an Edge root layout', async () => {
    const page = await next.render$('/')
    expect(page('#runtime').text()).toBe('nodejs')
    const response = await next.fetch('/missing')
    expect(response.status).toBe(404)
    const html = await response.text()
    expect(html).toContain('<p id="runtime">nodejs</p>')
    expect(html).toContain('<p id="node-api">function</p>')

    const middleware = await next.readJSON(
      '.next/server/middleware-manifest.json'
    )
    expect(middleware.functions['/_not-found/page']).toBeUndefined()
  })
})
