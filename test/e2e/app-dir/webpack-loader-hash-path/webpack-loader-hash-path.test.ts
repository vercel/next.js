import { nextTestSetup } from 'e2e-utils'

// The configured loader is a Turbopack rule.
// @force-gate turbopack
describe('webpack-loader-hash-path', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('resolves a configured loader whose path contains a #', async () => {
    const $ = await next.render$('/')
    expect($('#plain').text()).toBe('no-query')
    expect($('#query').text()).toBe('?label=a#b')
  })
})
