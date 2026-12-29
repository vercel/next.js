import { nextTestSetup } from 'e2e-utils'

describe('synthetic not-found config: ignored edge exports', () => {
  const { next } = nextTestSetup({
    files: `${__dirname}/fixtures/not-found`,
  })

  // TODO: Align Turbopack's synthetic not-found runtime with root layout inheritance.
  // @gate !turbopack
  it('inherits the root layout runtime instead of the not-found exports', async () => {
    const response = await next.fetch('/missing')
    expect(response.status).toBe(404)
    // Match webpack's questionable behavior: the synthetic /_not-found/page entry
    // inherits runtime and deployment config from the root layout, ignoring the
    // edge, sfo1, and maxDuration: 20 exports from app/not-found.tsx.
    // TODO: Revisit whether both bundlers should honor the not-found exports.
    expect(await response.text()).toContain(
      '<p id="not-found-runtime">nodejs</p>'
    )

    const functionsConfig = await next.readJSON(
      '.next/server/functions-config-manifest.json'
    )
    // The shared JS manifest writer omits the synthetic not-found entry.
    expect(functionsConfig.functions['/_not-found']).toBeUndefined()
    expect(functionsConfig.functions['/']).toEqual({
      regions: ['iad1'],
      maxDuration: 10,
    })

    const middleware = await next.readJSON(
      '.next/server/middleware-manifest.json'
    )
    expect(middleware.functions['/_not-found/page']).toBeUndefined()
  })
})
