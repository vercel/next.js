import { nextTestSetup } from 'e2e-utils'

// The configured loader is a Turbopack rule.
// @force-gate turbopack
describe('webpack-loader-hash-path', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('resolves a configured loader whose path contains a #', async () => {
    const $ = await next.render$('/')
    // Without options, this.query is the empty options object.
    expect($('#plain').text()).toBe('{} in fixtures')
    expect($('#query').text()).toBe('?label=a#b in fixtures')
  })

  it('resolves inline loader and resource paths that contain a #', async () => {
    const $ = await next.render$('/')
    expect($('#inline').text()).toBe('?label=inline in fixtures')
    // A pitch forwards remainingRequest, which escapes each # in a path as \0#.
    expect($('#pitched').text()).toBe('?label=pitched#x in d#dir')
  })
})
