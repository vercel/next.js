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
        `document.getElementsByTagName('next-route-announcer')[0]?.shadowRoot.childNodes[0]?.innerHTML`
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

    it('updates the announcement after translation replaces its text node', async () => {
      const browser = await next.browser('/page-with-h1')
      await browser.elementById('page-with-title').click()
      await retry(async () => {
        expect(await getAnnouncerContent(browser)).toBe('page-with-title')
      })

      // Simulate a translator replacing the text without reloading the page.
      await browser.eval(() => {
        const region = document
          .querySelector('next-route-announcer')
          ?.shadowRoot?.getElementById('__next-route-announcer__')
        if (!region) throw new Error('Missing route announcer')
        const text = document
          .createTreeWalker(region, NodeFilter.SHOW_TEXT)
          .nextNode()
        if (!(text instanceof Text)) throw new Error('Missing announcement')

        const translation = document.createElement('font')
        translation.textContent = 'Translated title'
        text.replaceWith(translation)
      })

      await browser.elementById('page-with-empty-h1').click()
      await browser.waitForElementByCss('#empty-heading')
      await retry(async () => {
        expect(await getAnnouncerContent(browser)).toBe('/page-with-empty-h1')
      })

      await browser.elementById('noop-layout-page-1').click()
      await retry(async () => {
        expect(await getAnnouncerContent(browser)).toBe('noop-layout/page-1')
      })
    })

    it('should announce route changes when h1 changes inside an inner layout', async () => {
      const browser = await next.browser('/noop-layout/page-1')
      await browser.elementById('noop-layout-page-2').click()
      await check(() => getAnnouncerContent(browser), 'noop-layout/page-2')
    })
  })
})
