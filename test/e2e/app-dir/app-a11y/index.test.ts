import { nextTestSetup, type Playwright } from 'e2e-utils'
import { check, retry } from 'next-test-utils'

describe('app a11y features', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    packageJson: {},
  })

  describe('route announcer', () => {
    async function getAnnouncerContent(browser: Playwright) {
      return browser.eval(
        `document.getElementsByTagName('next-route-announcer')[0]?.shadowRoot.childNodes[0]?.textContent`
      )
    }

    it('should not announce the initital title', async () => {
      const browser = await next.browser('/page-with-h1')
      await check(() => getAnnouncerContent(browser), '')
    })

    it('should announce document.title changes', async () => {
      const browser = await next.browser('/page-with-h1')
      await browser.elementById('page-with-title').click()
      await check(() => getAnnouncerContent(browser), 'page-with-title')
    })

    it('should announce h1 changes', async () => {
      const browser = await next.browser('/page-with-h1')
      await browser.elementById('noop-layout-page-1').click()
      await check(() => getAnnouncerContent(browser), 'noop-layout/page-1')
    })

    it('should announce the pathname when the page has no title or heading text', async () => {
      const browser = await next.browser('/page-without-title')
      await retry(async () => {
        expect(await getAnnouncerContent(browser)).toBe('')
      })

      await browser.elementById('page-with-empty-h1').click()
      await browser.waitForElementByCss('#empty-heading')
      await retry(async () => {
        expect(await browser.url()).toMatch(/\?from=link#empty-heading$/)
        expect(await getAnnouncerContent(browser)).toBe('/page-with-empty-h1')
      })

      await browser.elementById('page-without-title').click()
      await browser.waitForElementByCss('#untitled-page')
      await retry(async () => {
        expect(await getAnnouncerContent(browser)).toBe('/page-without-title')
      })
    })

    it('should announce route changes when h1 changes inside an inner layout', async () => {
      const browser = await next.browser('/noop-layout/page-1')
      await browser.elementById('noop-layout-page-2').click()
      await check(() => getAnnouncerContent(browser), 'noop-layout/page-2')
    })

    it.each(['replace', 'reparent'] as const)(
      'updates announcements after translation DOM mutation (%s)',
      async (mode) => {
        const browser = await next.browser('/page-with-h1')
        await browser.elementById('page-with-title').click()
        await check(() => getAnnouncerContent(browser), 'page-with-title')

        // Simulate Chrome Translate rewriting the live region's DOM without
        // relying on a translation service.
        await browser.eval(`((mode) => {
          const region = document
            .getElementsByTagName('next-route-announcer')[0]
            ?.shadowRoot?.childNodes[0]
          if (!region) throw new Error('Missing route announcer')
          const text = document
            .createTreeWalker(region, NodeFilter.SHOW_TEXT)
            .nextNode()
          if (!(text instanceof Text)) throw new Error('Missing announcement text')

          const outer = document.createElement('font')
          const inner = document.createElement('font')
          outer.appendChild(inner)
          text.replaceWith(outer)
          if (mode === 'reparent') {
            inner.appendChild(text)
          } else {
            inner.textContent = 'Translated title'
          }
        })(${JSON.stringify(mode)})`)

        await browser.elementById('page-with-empty-h1').click()
        await browser.waitForElementByCss('#empty-heading')
        await retry(async () => {
          expect(await browser.url()).toMatch(/\?from=link#empty-heading$/)
          expect(await getAnnouncerContent(browser)).toBe('/page-with-empty-h1')
        })

        // The translator's wrapper must not remain inside the live region.
        const hasFont = await browser.eval(`!!document
          .getElementsByTagName('next-route-announcer')[0]
          ?.shadowRoot?.querySelector('font')`)
        expect(hasFont).toBe(false)

        await browser.elementById('noop-layout-page-1').click()
        await retry(async () => {
          expect(await getAnnouncerContent(browser)).toBe('noop-layout/page-1')
        })
      }
    )
  })
})
