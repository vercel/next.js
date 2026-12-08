import { nextTestSetup, type Playwright } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('app a11y features', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    packageJson: {},
  })

  describe('route announcer', () => {
    async function expectAnnouncement(browser: Playwright, text: string) {
      await retry(async () => {
        expect(
          await browser.eval(
            () =>
              document
                .querySelector('next-route-announcer')
                ?.shadowRoot?.getElementById('__next-route-announcer__')
                ?.textContent
          )
        ).toBe(text)
      })
    }

    it('should not announce the initial title', async () => {
      const browser = await next.browser('/page-with-h1')
      await expectAnnouncement(browser, '')
    })

    it('should announce document.title changes', async () => {
      const browser = await next.browser('/page-with-h1')
      await browser.elementById('page-with-title').click()
      await expectAnnouncement(browser, 'page-with-title')
    })

    it('should announce h1 changes', async () => {
      const browser = await next.browser('/page-with-h1')
      await browser.elementById('noop-layout-page-1').click()
      await expectAnnouncement(browser, 'noop-layout/page-1')
    })

    it('should announce route changes when h1 changes inside an inner layout', async () => {
      const browser = await next.browser('/noop-layout/page-1')
      await browser.elementById('noop-layout-page-2').click()
      await expectAnnouncement(browser, 'noop-layout/page-2')
    })

    it('should clear a translated announcement and continue announcing on client navigations', async () => {
      const browser = await next.browser('/page-without-title')
      await browser.elementById('page-with-title').click()
      await expectAnnouncement(browser, 'page-with-title')

      await browser.eval(() => {
        const announcer = document
          .querySelector('next-route-announcer')
          ?.shadowRoot?.getElementById('__next-route-announcer__')
        if (!announcer) throw new Error('Expected the route announcer')
        const text = document
          .createTreeWalker(announcer, NodeFilter.SHOW_TEXT)
          .nextNode()
        if (!(text instanceof Text))
          throw new Error('Expected announcement text')

        // Simulate the DOM rewrite performed by Chrome Translate without
        // depending on the browser UI or a network translation service.
        const wrapper = document.createElement('font')
        const translation = document.createElement('font')
        translation.textContent = 'Translated title'
        wrapper.appendChild(translation)
        text.replaceWith(wrapper)
        announcer.dataset.testTranslated = 'true'
      })
      await expectAnnouncement(browser, 'Translated title')

      await browser.elementById('page-without-title').click()
      expect(await browser.elementById('untitled-page').text()).toBe('Untitled')
      await expectAnnouncement(browser, '')
      expect(
        await browser
          .elementByCss('#__next-route-announcer__')
          .getAttribute('data-test-translated')
      ).toBe('true')

      await browser.elementById('page-with-title').click()
      await expectAnnouncement(browser, 'page-with-title')
    })
  })
})
