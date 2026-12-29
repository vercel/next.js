import type { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

export function registerNavigationHistory({
  next,
}: ReturnType<typeof nextTestSetup>) {
  describe('scroll restoration', () => {
    it('should restore original scroll position when navigating back', async () => {
      const browser = await next.browser('/scroll-restoration', {
        // throttling the CPU to rule out flakiness based on how quickly the page loads
        cpuThrottleRate: 6,
      })

      const body = await browser.elementByCss('body')
      expect(await body.text()).toContain('Item 50')
      await browser.elementById('load-more').click()
      await browser.elementById('load-more').click()
      await browser.elementById('load-more').click()
      expect(await body.text()).toContain('Item 200')

      // scroll to the bottom of the page
      await browser.eval('window.scrollTo(0, document.body.scrollHeight)')

      // grab the current position
      const scrollPosition = await browser.eval('window.pageYOffset')

      await browser.elementByCss("[href='/scroll-restoration/other']").click()
      await retry(async () => {
        await browser.elementById('back-button').click()
      })

      const newScrollPosition = await browser.eval('window.pageYOffset')

      // confirm that the scroll position was restored
      expect(newScrollPosition).toEqual(scrollPosition)
    })
  })

  describe('browser back to a revalidated page', () => {
    it('should load the page', async () => {
      const browser = await next.browser('/popstate-revalidate')
      expect(await browser.elementByCss('h1').text()).toBe('Home')
      await browser.elementByCss("[href='/popstate-revalidate/foo']").click()
      await browser.waitForElementByCss('#submit-button')
      expect(await browser.elementByCss('h1').text()).toBe('Form')
      await browser.elementById('submit-button').click()

      await retry(async () => {
        expect(await browser.elementByCss('body').text()).toContain(
          'Form Submitted.'
        )
      })

      await browser.back()

      await retry(async () => {
        expect(await browser.elementByCss('h1').text()).toBe('Home')
      })
    })
  })

  describe('browser back after a push followed by a refresh', () => {
    it('should load the previous page', async () => {
      const browser = await next.browser('/push-and-refresh')
      expect(await browser.elementByCss('h1').text()).toBe('Home')
      const historyLength = await browser.eval('window.history.length')

      await browser.elementById('push-and-refresh').click()

      await retry(async () => {
        expect(await browser.elementByCss('h1').text()).toBe('Target')
      })
      await retry(async () => {
        expect(await browser.eval('window.history.length')).toBe(
          historyLength + 1
        )
      })

      await browser.back()

      await retry(async () => {
        expect(await browser.elementByCss('h1').text()).toBe('Home')
      })
    })
  })

  describe('replace during a push that has not committed', () => {
    it('should supersede the pending push', async () => {
      const browser = await next.browser('/push-and-replace')
      // Compile the destination pages so the push settles before the replace.
      await browser.eval(
        `Promise.all([
          fetch('/push-and-replace/suspended'),
          fetch('/push-and-replace/other'),
        ]).then(() => 'ok')`
      )
      expect(await browser.elementByCss('h1').text()).toBe('Home')
      const historyLength = await browser.eval('window.history.length')

      await browser.elementById('push-and-replace').click()

      await retry(async () => {
        expect(await browser.elementByCss('h1').text()).toBe('Other')
      })
      expect(await browser.url()).toContain('/push-and-replace/other')
      expect(await browser.eval('window.history.length')).toBe(historyLength)
    })
  })
}
