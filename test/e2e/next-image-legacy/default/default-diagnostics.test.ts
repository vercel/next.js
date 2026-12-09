import { nextTestSetup, isNextDev } from 'e2e-utils'
import {
  waitForRedbox,
  waitForNoRedbox,
  getRedboxHeader,
  retry,
} from 'next-test-utils'

describe('Image Component Tests', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  if (isNextDev) {
    it('should show missing src error', async () => {
      const browser = await next.browser('/missing-src')

      await waitForNoRedbox(browser)

      await retry(async () => {
        const logs = (await browser.log()).map((log) => log.message).join('\n')
        expect(logs).toMatch(/Image is missing required "src" property/gm)
      })
    })

    it('should show invalid src error', async () => {
      const browser = await next.browser('/invalid-src')

      await waitForRedbox(browser)
      expect(await getRedboxHeader(browser)).toContain(
        'Invalid src prop (https://google.com/test.png) on `next/image`, hostname "google.com" is not configured under images in your `next.config.js`'
      )
    })

    it('should show invalid src error when protocol-relative', async () => {
      const browser = await next.browser('/invalid-src-proto-relative')

      await waitForRedbox(browser)
      expect(await getRedboxHeader(browser)).toContain(
        'Failed to parse src "//assets.example.com/img.jpg" on `next/image`, protocol-relative URL (//) must be changed to an absolute URL (http:// or https://)'
      )
    })

    it('should show error when string src and placeholder=blur and blurDataURL is missing', async () => {
      const browser = await next.browser('/invalid-placeholder-blur')

      await waitForRedbox(browser)
      expect(await getRedboxHeader(browser)).toContain(
        `Image with src "/test.png" has "placeholder='blur'" property but is missing the "blurDataURL" property.`
      )
    })

    it('should show error when not numeric string width or height', async () => {
      const browser = await next.browser('/invalid-width-or-height')

      await waitForRedbox(browser)
      expect(await getRedboxHeader(browser)).toContain(
        `Image with src "/test.jpg" has invalid "width" or "height" property. These should be numeric values.`
      )
    })

    it('should show error when static import and placeholder=blur and blurDataUrl is missing', async () => {
      const browser = await next.browser('/invalid-placeholder-blur-static')

      await waitForRedbox(browser)
      expect(await getRedboxHeader(browser)).toMatch(
        /Image with src "(.*)bmp" has "placeholder='blur'" property but is missing the "blurDataURL" property/
      )
    })

    it('should warn when img with layout=responsive is inside flex container', async () => {
      const browser = await next.browser('/layout-responsive-inside-flex')
      await browser.eval(`document.getElementById("img").scrollIntoView()`)
      await retry(async () => {
        const logs = (await browser.log()).map((log) => log.message).join('\n')
        expect(logs).toMatch(
          /Image with src (.*)jpg(.*) may not render properly as a child of a flex container. Consider wrapping the image with a div to configure the width/gm
        )
      })
      await waitForNoRedbox(browser)
    })

    it('should warn when img with layout=fill is inside a container without position relative', async () => {
      const browser = await next.browser('/layout-fill-inside-nonrelative')
      await browser.eval(`document.querySelector("footer").scrollIntoView()`)
      await new Promise((resolve) => setTimeout(resolve, 1000))
      const warnings = (await browser.log())
        .map((log) => log.message)
        .join('\n')
      expect(warnings).toMatch(
        /Image with src (.*)jpg(.*) may not render properly with a parent using position:"static". Consider changing the parent style to position:"relative"/gm
      )
      expect(warnings).not.toMatch(
        /Image with src (.*)png(.*) may not render properly/gm
      )
      expect(warnings).not.toMatch(
        /Image with src (.*)avif(.*) may not render properly/gm
      )
      expect(warnings).not.toMatch(
        /Image with src (.*)webp(.*) may not render properly/gm
      )
      await waitForNoRedbox(browser)
    })

    it('should warn when using a very small image with placeholder=blur', async () => {
      const browser = await next.browser('/small-img-import')

      const warnings = (await browser.log())
        .map((log) => log.message)
        .join('\n')
      await waitForNoRedbox(browser)
      expect(warnings).toMatch(
        /Image with src (.*)jpg(.*) is smaller than 40x40. Consider removing(.*)/gm
      )
    })

    it('should warn when quality is 50', async () => {
      const browser = await next.browser('/quality-50')

      const warnings = (await browser.log())
        .map((log) => log.message)
        .join('\n')
      await waitForNoRedbox(browser)
      expect(warnings).toMatch(
        /Image with src (.*)jpg(.*) is using quality "50" which is not configured in images.qualities \[75\]. Please update your config to \[50, 75\]./gm
      )
    })

    it('should not warn when Image is child of p', async () => {
      const browser = await next.browser('/inside-paragraph')

      const warnings = (await browser.log())
        .map((log) => log.message)
        .join('\n')
      await waitForNoRedbox(browser)
      expect(warnings).not.toMatch(
        /Expected server HTML to contain a matching/gm
      )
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
      const warnings = (await browser.log())
        .map((log) => log.message)
        .join('\n')
      await waitForNoRedbox(browser)
      expect(warnings).toMatch(
        /Image with src (.*)test(.*) was detected as the Largest Contentful Paint/gm
      )
    })

    it('should warn when loader is missing width', async () => {
      const browser = await next.browser('/invalid-loader')
      await browser.eval(`document.querySelector("footer").scrollIntoView()`)
      const warnings = (await browser.log())
        .map((log) => log.message)
        .join('\n')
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
      const warnings = (await browser.log())
        .map((log) => log.message)
        .join('\n')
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
      const warnings = (await browser.log())
        .map((log) => log.message)
        .join('\n')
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
  } else {
    it('should not create an image folder in server/chunks', async () => {
      expect(await next.hasFile('.next/server/chunks/static/media')).toBeFalsy()
    })
  }
})
