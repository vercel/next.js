import { nextTestSetup } from 'e2e-utils'
import { waitForNoRedbox, retry } from 'next-test-utils'

// These warnings are only emitted by the development server.
// @force-gate dev
describe('Image Component Tests', () => {
  const { next } = nextTestSetup({ files: __dirname })

  it('should not warn when Image is child of p', async () => {
    const browser = await next.browser('/inside-paragraph')

    const warnings = (await browser.log()).map((log) => log.message).join('\n')
    await waitForNoRedbox(browser)
    expect(warnings).not.toMatch(/Expected server HTML to contain a matching/gm)
    expect(warnings).not.toMatch(/cannot appear as a descendant/gm)
  })

  it('should warn when priority prop is missing on LCP image', async () => {
    const browser = await next.browser('/priority-missing-warning')
    await retry(async () => {
      const result = await browser.eval(
        `document.getElementById('responsive').naturalWidth`
      )
      expect(result).toBeGreaterThan(0)
    })
    await new Promise((resolve) => setTimeout(resolve, 1000))
    const warnings = (await browser.log()).map((log) => log.message).join('\n')
    await waitForNoRedbox(browser)
    expect(warnings).toMatch(
      /Image with src (.*)test(.*) was detected as the Largest Contentful Paint/gm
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

  it('should warn when using sizes with incorrect layout', async () => {
    const browser = await next.browser('/invalid-sizes')
    await browser.eval(`document.querySelector("footer").scrollIntoView()`)
    const warnings = (await browser.log()).map((log) => log.message).join('\n')
    await waitForNoRedbox(browser)
    expect(warnings).toMatch(
      /Image with src (.*)png(.*) has "sizes" property but it will be ignored/gm
    )
    expect(warnings).toMatch(
      /Image with src (.*)jpg(.*) has "sizes" property but it will be ignored/gm
    )
    expect(warnings).not.toMatch(
      /Image with src (.*)webp(.*) has "sizes" property but it will be ignored/gm
    )
    expect(warnings).not.toMatch(
      /Image with src (.*)gif(.*) has "sizes" property but it will be ignored/gm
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
    ).toBe('/test.svg 1x, /test.svg 2x')
  })

  it('should warn at most once even after state change', async () => {
    const browser = await next.browser('/warning-once')
    await browser.eval(`document.querySelector("footer").scrollIntoView()`)
    await browser.eval(`document.querySelector("button").click()`)
    await browser.eval(`document.querySelector("button").click()`)
    const count = await browser.eval(
      `document.querySelector("button").textContent`
    )
    expect(count).toBe('Count: 2')
    await retry(async () => {
      const result = await browser.eval(
        'document.getElementById("w").naturalWidth'
      )
      expect(result).toBeGreaterThan(0)
    })
    await new Promise((resolve) => setTimeout(resolve, 1000))
    const warnings = (await browser.log())
      .map((log) => log.message)
      .filter((log) => log.startsWith('Image with src'))

    expect(warnings[0]).toMatch(
      'Image with src "/test.png" is using next/legacy/image which is deprecated and will be removed in a future version of Next.js.'
    )
    expect(warnings[1]).toMatch(
      'Image with src "/test.png" has "sizes" property but it will be ignored.'
    )
    expect(warnings[2]).toMatch(
      'Image with src "/test.png" was detected as the Largest Contentful Paint (LCP).'
    )
    expect(warnings.length).toBe(3)
  })
})
