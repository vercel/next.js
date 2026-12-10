import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import type { Page } from 'playwright'

type Hint = [string | null, string | null]

const isChromium = (process.env.BROWSER_NAME || 'chrome') === 'chrome'

const routers = [
  ['App Router', '/app-resize-preload'],
  ['Pages Router', '/pages-resize-preload'],
] as const

const isImage = (url: URL) =>
  url.pathname === '/_next/image' ||
  url.pathname.endsWith('/wide.png') ||
  url.pathname === '/test.jpg'

const isReplacementImage = (url: URL) =>
  (url.pathname === '/wide.png' && url.searchParams.has('w')) ||
  (url.pathname === '/_next/image' &&
    url.searchParams.get('url') === '/test.jpg')

describe('next/image preload after the image has loaded', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  async function open(path: string) {
    const imageRequests: string[] = []
    let page!: Page

    const browser = await next.browser(path, {
      async beforePageLoad(p: Page) {
        page = p
        if (isChromium) {
          const session = await page.context().newCDPSession(page)
          await session.send('Emulation.setDeviceMetricsOverride', {
            width: 1200,
            height: 900,
            deviceScaleFactor: 2,
            mobile: false,
          })
        } else {
          await page.setViewportSize({ width: 1200, height: 900 })
        }
        page.on('request', (request) => {
          if (isImage(new URL(request.url()))) {
            imageRequests.push(request.url())
          }
        })
      },
    })

    const hints = async (): Promise<Hint[]> =>
      browser.eval(() =>
        Array.from(
          document.querySelectorAll('link[rel="preload"][as="image"]')
        ).map(
          (link): Hint => [
            link.getAttribute('imagesrcset'),
            link.getAttribute('imagesizes'),
          ]
        )
      )
    const img = () =>
      browser.eval(() => {
        const el = document.querySelector<HTMLImageElement>('#resize-preload')!
        return {
          srcset: el.getAttribute('srcset'),
          sizes: el.getAttribute('sizes'),
          currentSrc: el.currentSrc,
          complete: el.complete,
          naturalWidth: el.naturalWidth,
        }
      })
    // Let the re-render commit and the browser settle on a candidate.
    const settle = () =>
      browser.eval(async () => {
        const el = document.querySelector<HTMLImageElement>('#resize-preload')!
        await el.decode().catch(() => {})
        await new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve))
        )
      })

    // Wait until next/image has handled the first load.
    await retry(async () => {
      expect(
        Number(await browser.elementByCss('#loads').text())
      ).toBeGreaterThanOrEqual(1)
      const state = await img()
      expect(state.complete).toBe(true)
      expect(state.naturalWidth).toBeGreaterThan(0)
    })
    await settle()

    if (isChromium) {
      expect(
        await browser.eval(() => [
          window.innerWidth,
          window.innerHeight,
          window.devicePixelRatio,
        ])
      ).toEqual([1200, 900, 2])
    }

    return { browser, page, imageRequests, hints, img, settle }
  }

  // Removing a hint is fine (next/head drops it in the Pages Router), adding
  // one is not.
  const expectNoNewHints = (after: Hint[], before: Hint[]) => {
    for (const hint of after) {
      expect(before).toContainEqual(hint)
    }
  }

  const widthOf = (url: string) => Number(new URL(url).searchParams.get('w'))

  describe.each(routers)('%s', (_router, base) => {
    it('should preload the image in the server-rendered HTML', async () => {
      const $ = await next.render$(`${base}/px-shrink`)
      const hint = $('link[rel="preload"][as="image"]')
      expect(hint.attr('imagesrcset')).toContain('%2Fwide.png')
      expect(hint.attr('imagesizes')).toBe('1000px')
    })

    it.each([
      ['px-shrink', '100px'],
      ['vw-shrink', '33vw'],
      // A custom loader returning document-relative URLs (`wide.png?w=…`).
      ['relative-shrink', '100px'],
    ])(
      'should not fetch another candidate after %s',
      async (scenario, nextSizes) => {
        const { browser, imageRequests, hints, img, settle } = await open(
          `${base}/${scenario}`
        )
        const before = await img()
        expect(before.srcset?.startsWith('wide.png?w=')).toBe(
          scenario === 'relative-shrink'
        )
        const hintsBefore = await hints()
        const requestsBefore = imageRequests.length

        await browser.elementByCss('#update-sizes').click()
        await retry(async () => {
          expect((await img()).sizes).toBe(nextSizes)
        })
        await settle()

        const after = await img()
        // 33vw allows smaller widths, so the srcset string itself changes.
        expect(after.srcset === before.srcset).toBe(scenario !== 'vw-shrink')
        // Chromium keeps showing the larger candidate it has already loaded,
        // so nothing is fetched. Other browsers may switch the img to the
        // smaller candidate, which is the only request allowed for them.
        expect(
          imageRequests
            .slice(requestsBefore)
            .filter((url) => isChromium || url !== after.currentSrc)
        ).toEqual([])
        expect(after.currentSrc).toBe(
          isChromium ? before.currentSrc : after.currentSrc
        )
        expectNoNewHints(await hints(), hintsBefore)
      }
    )

    it('should let the img fetch a larger candidate without a new preload', async () => {
      const { browser, imageRequests, hints, img } = await open(
        `${base}/px-grow`
      )
      const before = await img()
      const hintsBefore = await hints()
      const requestsBefore = imageRequests.length

      await browser.elementByCss('#update-sizes').click()
      await retry(async () => {
        const after = await img()
        expect(after.sizes).toBe('1000px')
        expect(after.complete).toBe(true)
        expect(widthOf(after.currentSrc)).toBeGreaterThan(
          widthOf(before.currentSrc)
        )
      })

      const after = await img()
      // Only the img's own request for the larger candidate.
      expect(imageRequests.slice(requestsBefore)).toEqual([after.currentSrc])
      expectNoNewHints(await hints(), hintsBefore)
    })

    it.each([
      ['replace-src', '%2Ftest.jpg'],
      ['change-loader', '/wide.png?w='],
    ])(
      'should preload new candidate URLs after %s',
      async (button, candidate) => {
        const { browser, page, hints, img } = await open(`${base}/px-shrink`)

        // Hold the new candidates until the preload has been asserted: the
        // Pages Router removes the hint again once the new image has loaded.
        let release!: () => void
        const released = new Promise<void>((resolve) => {
          release = resolve
        })
        await page.route(isReplacementImage, async (route) => {
          await released
          await route.continue()
        })

        try {
          await browser.elementByCss(`#${button}`).click()
          await retry(async () => {
            const after = await img()
            expect(after.srcset).toContain(candidate)
            expect(await hints()).toContainEqual([after.srcset, after.sizes])
          })
        } finally {
          release()
        }

        await retry(async () => {
          const after = await img()
          expect(after.complete).toBe(true)
          expect(after.naturalWidth).toBeGreaterThan(0)
          expect(after.currentSrc).toContain(candidate)
        })
      }
    )
  })
})
