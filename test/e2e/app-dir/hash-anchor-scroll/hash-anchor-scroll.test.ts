import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

const sectionTop = `document.querySelector('#section').getBoundingClientRect().top`

describe('App Router hash scrolling', () => {
  const { next } = nextTestSetup({ files: __dirname })

  it.each(['native-link', 'next-link'])(
    'scrolls on repeat clicks on %s',
    async (id) => {
      const browser = await next.browser('/')
      const sectionUrl = next.url + '/#section'

      for (let click = 0; click < 2; click++) {
        await browser.eval('window.scrollTo(0, 0)')
        expect(await browser.eval('window.scrollY')).toBe(0)
        await browser.elementById(id).click()
        await retry(
          async () => {
            expect(await browser.url()).toBe(sectionUrl)
            expect(await browser.eval(sectionTop)).toBeCloseTo(32, 0)
          },
          undefined,
          undefined,
          `after click ${click + 1}`
        )
      }
    }
  )

  it('matches a plain HTML page when reloading with a fragment', async () => {
    async function reloadFromTop(path: string, waitHydration: boolean) {
      const browser = await next.browser(path, { waitHydration })
      await retry(async () => {
        expect(await browser.eval(sectionTop)).toBeCloseTo(32, 0)
      })

      await browser.eval('window.scrollTo(0, 0)')
      expect(await browser.eval('window.scrollY')).toBe(0)
      // Chromium exposes HTTP cache eviction; other engines still perform a
      // full document reload rather than a client router refresh.
      if (global.browserName === 'chrome') {
        await browser.clearBrowserCache()
      }
      await browser.refresh()

      expect(await browser.url()).toBe(next.url + path)
      expect(
        await browser.eval(`performance.getEntriesByType('navigation')[0].type`)
      ).toBe('reload')
      const top: number = await browser.eval(sectionTop)
      return top
    }

    // A reload can restore the previous scroll position instead of jumping to
    // the fragment. Compare with the same browser serving plain HTML over HTTP.
    const nativeTop = await reloadFromTop('/native-anchor.html#section', false)
    const appTop = await reloadFromTop('/#section', true)
    expect(appTop).toBeCloseTo(nativeTop, 0)
  })
})
