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

    it('should announce the pathname when the page has no title or heading text', async () => {
      const browser = await next.browser('/page-without-title')
      await expectAnnouncement(browser, '')

      await browser.elementById('page-with-empty-h1').click()
      await browser.waitForElementByCss('#empty-heading')
      await retry(async () => {
        expect(await browser.url()).toMatch(/\?from=link#empty-heading$/)
      })
      await expectAnnouncement(browser, '/page-with-empty-h1')

      await browser.elementById('page-without-title').click()
      await browser.waitForElementByCss('#untitled-page')
      await expectAnnouncement(browser, '/page-without-title')
    })

    it('should announce route changes when h1 changes inside an inner layout', async () => {
      const browser = await next.browser('/noop-layout/page-1')
      await browser.elementById('noop-layout-page-2').click()
      await expectAnnouncement(browser, 'noop-layout/page-2')
    })

    it.each(['replace', 'reparent'] as const)(
      'should replace a translated announcement and continue announcing on client navigations (%s)',
      async (mode) => {
        const browser = await next.browser('/page-without-title')
        await browser.elementById('page-with-title').click()
        await expectAnnouncement(browser, 'page-with-title')

        await browser.eval((mutationMode: 'replace' | 'reparent') => {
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
          wrapper.appendChild(translation)
          text.replaceWith(wrapper)
          if (mutationMode === 'reparent') {
            text.data = 'Translated title'
            translation.appendChild(text)
          } else {
            translation.textContent = 'Translated title'
          }
          announcer.dataset.testTranslated = 'true'
        }, mode)
        await expectAnnouncement(browser, 'Translated title')

        await browser.elementById('page-without-title').click()
        await browser.waitForElementByCss('#untitled-page')
        expect(await browser.elementById('untitled-page').text()).toBe(
          'Untitled page'
        )
        await expectAnnouncement(browser, '/page-without-title')
        expect(
          await browser.eval(() =>
            Boolean(
              document
                .querySelector('next-route-announcer')
                ?.shadowRoot?.getElementById('__next-route-announcer__')
                ?.querySelector('font')
            )
          )
        ).toBe(false)
        expect(
          await browser
            .elementByCss('#__next-route-announcer__')
            .getAttribute('data-test-translated')
        ).toBe('true')

        await browser.elementById('page-with-title').click()
        await expectAnnouncement(browser, 'page-with-title')
      }
    )
  })
})
