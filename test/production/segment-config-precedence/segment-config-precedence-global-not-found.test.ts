import { nextTestSetup } from 'e2e-utils'

// globalNotFound replaces the synthetic 404 entry used by the other fixtures.
// @force-gate !cacheComponents
describe('global-not-found deployment exports', () => {
  const { next } = nextTestSetup({
    files: `${__dirname}/fixtures/global-not-found`,
  })

  // TODO: Align Turbopack's global-not-found runtime with webpack's Node.js entry.
  // @gate !turbopack
  it('does not turn a global 404 into an Edge function with regions', async () => {
    const response = await next.fetch('/missing')
    expect(response.status).toBe(404)
    expect(await response.text()).toContain('<p id="runtime">nodejs</p>')

    const middleware = await next.readJSON(
      '.next/server/middleware-manifest.json'
    )
    expect(middleware.functions['/_not-found/page']).toBeUndefined()
  })
})
