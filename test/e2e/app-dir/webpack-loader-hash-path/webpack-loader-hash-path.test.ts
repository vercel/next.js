import { nextTestSetup } from 'e2e-utils'

// The configured loader rules are Turbopack rules.
// @force-gate turbopack
describe('webpack-loader-hash-path', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('resolves loaders and resources under directories containing # and forwards fragments', async () => {
    const $ = await next.render$('/')
    // Without options, this.query is the empty options object.
    expect($('#plain').text()).toBe('{} in fixtures')
    expect($('#query').text()).toBe('?label=a#b in fixtures')
    expect($('#hash-dir').text()).toBe('{} in d#dir')
    expect($('#hash-dir-query').text()).toBe('{} in d#dir?q=1#frag')
  })

  it('executes configured .mjs ESM loaders', async () => {
    const $ = await next.render$('/')
    expect($('#esm').text()).toBe('esm-loader')
  })
})
