import { nextTestSetup } from 'e2e-utils'

// The alias comes from a config in a subdirectory, in an array of extended
// configs.
describe('next-config-ts-nested-alias', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('should resolve aliases in next.config.ts and the files it imports', async () => {
    const $ = await next.render$('/')
    expect($('#config').text()).toBe('foobarbaz')
  })

  it('should resolve aliases in the app', async () => {
    const $ = await next.render$('/')
    expect($('#page').text()).toBe('baz')
  })
})
