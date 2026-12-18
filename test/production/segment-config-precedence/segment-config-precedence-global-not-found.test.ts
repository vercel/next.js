import { nextTestSetup } from 'e2e-utils'

// globalNotFound replaces the synthetic 404 entry used by the other fixtures.
// @force-gate !cacheComponents
describe('global-not-found deployment exports', () => {
  const { next } = nextTestSetup({
    files: `${__dirname}/fixtures/global-not-found`,
  })

  it('does not turn a global 404 into an Edge function with regions', async () => {
    const response = await next.fetch('/missing')
    expect(response.status).toBe(404)
    expect(await response.text()).toContain('<p id="runtime">nodejs</p>')

    const middleware = await next.readJSON(
      '.next/server/middleware-manifest.json'
    )
    expect(middleware.functions['/_not-found/page']).toBeUndefined()
  })

  it('omits maxDuration from deployment config but still applies render-time revalidation', async () => {
    const functions = await next.readJSON(
      '.next/server/functions-config-manifest.json'
    )
    const prerender = await next.readJSON('.next/prerender-manifest.json')

    // The ordinary page is a positive control for both manifest fields.
    expect(functions.functions['/']?.maxDuration).toBe(71)
    expect(prerender.routes['/']?.initialRevalidateSeconds).toBe(41)

    expect(functions.functions['/_not-found']?.maxDuration).toBeUndefined()
    expect(prerender.routes['/_not-found']?.initialRevalidateSeconds).toBe(37)
  })
})
