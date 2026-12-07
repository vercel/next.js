import {
  waitForRedbox,
  waitForNoRedbox,
  getRedboxHeader,
  retry,
} from 'next-test-utils'
import { isReact18, nextTestSetup, isNextDev } from 'e2e-utils'
import { existsSync } from 'fs'
import { join } from 'path'

// Deploy mode exclusion: This suite reads local build artifacts that deployments do not expose.
// Image URL assertions assume local-relative `/_next/image?url=...`
// paths and access to `.next/static` on disk; deploy mode rewrites URLs
// through the Vercel hostname and has no on-disk `.next/`.
// @force-gate !deploy
describe('Image Component Default Tests', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    disableAutoSkewProtection: true,
  })

  if (isNextDev) {
    it('should show missing src error', async () => {
      const browser = await next.browser('/missing-src')

      await waitForNoRedbox(browser)

      await retry(async () => {
        expect(
          (await browser.log()).map((log) => log.message).join('\n')
        ).toMatch(/Image is missing required "src" property/gm)
      })
    })

    it('should show empty string src error', async () => {
      const browser = await next.browser('/empty-string-src')

      await waitForNoRedbox(browser)

      await retry(async () => {
        expect(
          (await browser.log()).map((log) => log.message).join('\n')
        ).toMatch(/Image is missing required "src" property/gm)
      })
    })

    it('should show null src error', async () => {
      const browser = await next.browser('/invalid-src-null')

      await waitForNoRedbox(browser)

      await retry(async () => {
        expect(
          (await browser.log()).map((log) => log.message).join('\n')
        ).toMatch(/Image is missing required "src" property/gm)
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

    it('should show invalid src with leading space', async () => {
      const browser = await next.browser('/invalid-src-leading-space')
      await waitForRedbox(browser)
      expect(await getRedboxHeader(browser)).toContain(
        'Image with src " /test.jpg" cannot start with a space or control character.'
      )
    })

    it('should show invalid src with trailing space', async () => {
      const browser = await next.browser('/invalid-src-trailing-space')
      await waitForRedbox(browser)
      expect(await getRedboxHeader(browser)).toContain(
        'Image with src "/test.png " cannot end with a space or control character.'
      )
    })

    it('should show error when string src and placeholder=blur and blurDataURL is missing', async () => {
      const browser = await next.browser('/invalid-placeholder-blur')

      await waitForRedbox(browser)
      expect(await getRedboxHeader(browser)).toContain(
        `Image with src "/test.png" has "placeholder='blur'" property but is missing the "blurDataURL" property.`
      )
    })

    it('should show error when invalid width prop', async () => {
      const browser = await next.browser('/invalid-width')

      await waitForRedbox(browser)
      expect(await getRedboxHeader(browser)).toContain(
        `Image with src "/test.jpg" has invalid "width" property. Expected a numeric value in pixels but received "100%".`
      )
    })

    it('should show error when invalid Infinity width prop', async () => {
      const browser = await next.browser('/invalid-Infinity-width')

      await waitForRedbox(browser)
      expect(await getRedboxHeader(browser)).toContain(
        `Image with src "/test.jpg" has invalid "width" property. Expected a numeric value in pixels but received "Infinity".`
      )
    })

    it('should show error when invalid height prop', async () => {
      const browser = await next.browser('/invalid-height')

      await waitForRedbox(browser)
      expect(await getRedboxHeader(browser)).toContain(
        `Image with src "/test.jpg" has invalid "height" property. Expected a numeric value in pixels but received "50vh".`
      )
    })

    it('should show missing alt error', async () => {
      const browser = await next.browser('/missing-alt')

      await waitForNoRedbox(browser)

      await retry(async () => {
        expect(
          (await browser.log()).map((log) => log.message).join('\n')
        ).toMatch(/Image is missing required "alt" property/gm)
      })
    })

    it('should show error when missing width prop', async () => {
      const browser = await next.browser('/missing-width')

      await waitForRedbox(browser)
      expect(await getRedboxHeader(browser)).toContain(
        `Image with src "/test.jpg" is missing required "width" property.`
      )
    })

    it('should show error when missing height prop', async () => {
      const browser = await next.browser('/missing-height')

      await waitForRedbox(browser)
      expect(await getRedboxHeader(browser)).toContain(
        `Image with src "/test.jpg" is missing required "height" property.`
      )
    })

    it('should show error when width prop on fill image', async () => {
      const browser = await next.browser('/invalid-fill-width')

      await waitForRedbox(browser)
      expect(await getRedboxHeader(browser)).toContain(
        `Image with src "/wide.png" has both "width" and "fill" properties.`
      )
    })

    it('should show error when CSS position changed on fill image', async () => {
      const browser = await next.browser('/invalid-fill-position')

      await waitForRedbox(browser)
      expect(await getRedboxHeader(browser)).toContain(
        `Image with src "/wide.png" has both "fill" and "style.position" properties. Images with "fill" always use position absolute - it cannot be modified.`
      )
    })

    it('should show error when static import and placeholder=blur and blurDataUrl is missing', async () => {
      const browser = await next.browser('/invalid-placeholder-blur-static')

      await waitForRedbox(browser)
      expect(await getRedboxHeader(browser)).toMatch(
        /Image with src "(.*)bmp" has "placeholder='blur'" property but is missing the "blurDataURL" property/
      )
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
        /Image with src (.*)jpg(.*) is using quality "50" which is not configured in images.qualities \[75\]. Please update your config to \[50, 75\]/gm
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

    it('should warn when preload prop is missing on LCP image', async () => {
      const browser = await next.browser('/preload-missing-warning')
      // Wait for image to load:
      await retry(async () => {
        const result = await browser.eval(
          `document.getElementById('responsive').naturalWidth`
        )
        expect(result).toBeGreaterThan(0)
      })
      await new Promise((r) => setTimeout(r, 1000))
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

    it('should not warn when data url image with fill and sizes props', async () => {
      const browser = await next.browser('/data-url-with-fill-and-sizes')
      const warnings = (await browser.log())
        .map((log) => log.message)
        .join('\n')
      await waitForNoRedbox(browser)
      expect(warnings).not.toMatch(
        /Image with src (.*) has "fill" but is missing "sizes" prop. Please add it to improve page performance/gm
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
      ).toBeFalsy()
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
      await new Promise((r) => setTimeout(r, 1000))
      const warnings = (await browser.log())
        .map((log) => log.message)
        .filter((log) => log.startsWith('Image with src'))
      expect(warnings[0]).toMatch(
        'Image with src "/test.png" was detected as the Largest Contentful Paint (LCP).'
      )
      expect(warnings.length).toBe(1)
    })
  } else {
    //server-only tests
    it('should not create an image folder in server/chunks', async () => {
      expect(
        existsSync(join(next.testDir, '.next/server/chunks/static/media'))
      ).toBeFalsy()
    })
    it('should render as unoptimized with missing src prop', async () => {
      const browser = await next.browser('/missing-src')

      const warnings = (await browser.log()).filter(
        (log) => log.source === 'error'
      )

      expect(warnings).toEqual([])

      expect(await browser.elementById('img').getAttribute('src')).toBe(
        isReact18 ? '' : null
      )
      expect(await browser.elementById('img').getAttribute('srcset')).toBe(null)
      expect(await browser.elementById('img').getAttribute('width')).toBe('200')
      expect(await browser.elementById('img').getAttribute('height')).toBe(
        '300'
      )
    })
    it('should render as unoptimized with empty string src prop', async () => {
      const browser = await next.browser('/empty-string-src')

      const warnings = (await browser.log()).filter(
        (log) => log.source === 'error'
      )
      expect(warnings).toEqual([])

      expect(await browser.elementById('img').getAttribute('src')).toBe(
        isReact18 ? '' : null
      )
      expect(await browser.elementById('img').getAttribute('srcset')).toBe(null)
      expect(await browser.elementById('img').getAttribute('width')).toBe('200')
      expect(await browser.elementById('img').getAttribute('height')).toBe(
        '300'
      )
    })
  }
})
