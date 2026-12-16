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
