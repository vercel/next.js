import { nextTestSetup } from 'e2e-utils'

// The loader rule and its `as` are Turbopack options.
// @force-gate turbopack
describe('webpack-loader-inline-css', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('loads CSS from a server component when an inline request skips the configured loader', async () => {
    const browser = await next.browser('/')
    const color = (id: string) =>
      browser.eval(
        `getComputedStyle(document.getElementById(${JSON.stringify(id)})).color`
      )
    expect(await color('configured')).toBe('rgb(7, 8, 9)')
    expect(await color('suppressed')).toBe('rgb(1, 2, 3)')
  })
})
