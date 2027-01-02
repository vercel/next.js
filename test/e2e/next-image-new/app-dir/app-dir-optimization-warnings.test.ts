import { nextTestSetup } from 'e2e-utils'
import { waitForNoRedbox } from 'next-test-utils'

// These image warnings are surfaced by the development server.
// @force-gate dev
describe('Image Component App Dir Tests', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    disableAutoSkewProtection: true,
  })

  it('should warn when quality is 50', async () => {
    const browser = await next.browser('/quality-50')

    const warnings = (await browser.log()).map((log) => log.message).join('\n')
    await waitForNoRedbox(browser)
    expect(warnings).toMatch(
      /Image with src (.*)jpg(.*) is using quality "50" which is not configured in images.qualities \[75\]. Please update your config to \[50, 75\]./gm
    )
  })

  it('should warn when loader is missing width', async () => {
    const browser = await next.browser('/invalid-loader')
    await browser.eval(`document.querySelector("footer").scrollIntoView()`)
    const warnings = (await browser.log()).map((log) => log.message).join('\n')
    await waitForNoRedbox(browser)
    expect(warnings).toMatch(
      /Image with src (.*)png(.*) has a "loader" property that does not implement width/gm
    )
    expect(warnings).not.toMatch(
      /Image with src (.*)jpg(.*) has a "loader" property that does not implement width/gm
    )
    expect(warnings).not.toMatch(
      /Image with src (.*)webp(.*) has a "loader" property that does not implement width/gm
    )
    expect(warnings).not.toMatch(
      /Image with src (.*)gif(.*) has a "loader" property that does not implement width/gm
    )
    expect(warnings).not.toMatch(
      /Image with src (.*)tiff(.*) has a "loader" property that does not implement width/gm
    )
  })

  it('should not warn when data url image with fill and sizes props', async () => {
    const browser = await next.browser('/data-url-with-fill-and-sizes')
    const warnings = (await browser.log()).map((log) => log.message).join('\n')
    await waitForNoRedbox(browser)
    expect(warnings).not.toMatch(
      /Image with src (.*) has "fill" but is missing "sizes" prop. Please add it to improve page performance/gm
    )
  })

  it('should not warn when svg, even if with loader prop or without', async () => {
    const browser = await next.browser('/loader-svg')
    await browser.eval(`document.querySelector("footer").scrollIntoView()`)
    const warnings = (await browser.log()).map((log) => log.message).join('\n')
    await waitForNoRedbox(browser)
    expect(warnings).not.toMatch(
      /Image with src (.*) has a "loader" property that does not implement width/gm
    )
    expect(await browser.elementById('with-loader').getAttribute('src')).toBe(
      '/test.svg?size=256'
    )
    expect(
      await browser.elementById('with-loader').getAttribute('srcset')
    ).toBe('/test.svg?size=128 1x, /test.svg?size=256 2x')
    expect(
      await browser.elementById('without-loader').getAttribute('src')
    ).toBe('/test.svg')
    expect(
      await browser.elementById('without-loader').getAttribute('srcset')
    ).toBeFalsy()
  })
})
