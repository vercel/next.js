import { nextTestSetup } from 'e2e-utils'

// The `turbopackModuleType` import attribute is Turbopack-specific; the fixture
// can't be built with webpack.
// @force-gate turbopack
describe('turbopack-module-type-attribute', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('should import an SVG as a string with turbopackModuleType raw', async () => {
    const $ = await next.render$('/')
    expect($('#raw-svg').text()).toContain(
      'data-marker="module-type-svg-marker"'
    )
  })

  it('should keep the built-in image handling for imports without the attribute', async () => {
    const $ = await next.render$('/')
    expect(JSON.parse($('#image-svg').text())).toMatchObject({
      src: expect.stringContaining('.svg'),
      width: 24,
      height: 24,
    })
  })

  it('should import a file without a built-in rule with turbopackModuleType raw', async () => {
    const $ = await next.render$('/')
    expect($('#raw-txt').text()).toBe('Hello from turbopackModuleType raw\n')
  })

  it('should import an SVG as a URL with turbopackModuleType asset next to a plain import', async () => {
    const $ = await next.render$('/')
    const assetSvg = JSON.parse($('#asset-svg').text())
    expect(typeof assetSvg).toBe('string')
    expect(assetSvg).toContain('.svg')
  })

  it('should treat turbopackModuleType css on a .css file as a no-op', async () => {
    const browser = await next.browser('/same-type-css')
    expect(
      await browser.elementByCss('#module-type-css').getComputedCss('color')
    ).toBe('rgb(0, 128, 0)')
  })

  it('should treat turbopackModuleType ecmascript on a .js file as a no-op', async () => {
    const $ = await next.render$('/same-type-js')
    expect($('#module-type-ecmascript').text()).toBe('true')
  })

  it('should override a configured type with turbopackModuleType', async () => {
    const $ = await next.render$('/configured-raw')
    expect($('#configured-raw').text()).toContain(
      "export default 'value from the parsed module'"
    )
    expect($('#configured-raw-override').text()).toBe(
      'value from the parsed module'
    )
  })

  it('should treat turbopackModuleType as a no-op when it matches the configured type', async () => {
    const $ = await next.render$('/configured-text')
    expect($('#configured-text').text()).toBe(
      'Value is: replaced by the loader\n'
    )
    expect($('#configured-text-same').text()).toBe(
      'Value is: replaced by the loader\n'
    )
  })

  it('should keep the turbopackLoader output separate from a plain import with turbopackModuleType', async () => {
    const $ = await next.render$('/loader-and-type')
    expect($('#loader-and-type').text()).toBe(
      'Value is: replaced by the loader'
    )
    expect($('#loader-and-type-original').text()).toBe('Value is: PLACEHOLDER')
  })
})
