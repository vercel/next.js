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

    it('should announce a streamed title without first announcing the heading', async () => {
      const browser = await next.browser('/page-with-h1')
      await retry(async () => {
        expect(await getAnnouncerContent(browser)).toBe('')
      })
      await browser.eval(() => {
        const liveRegion = document.querySelector('next-route-announcer')!
          .shadowRoot!.firstElementChild!
        new MutationObserver(() => {
          if (liveRegion.textContent === 'Heading before metadata') {
            liveRegion.setAttribute('data-announced-heading', '')
          }
        }).observe(liveRegion, {
          childList: true,
          characterData: true,
          subtree: true,
        })
      })

      await browser.elementById('page-with-streamed-title').click()
      await retry(async () => {
        expect(await getAnnouncerContent(browser)).toBe('Streamed page title')
      })
      expect(
        await browser.eval(() =>
          document
            .querySelector('next-route-announcer')
            ?.shadowRoot?.firstElementChild?.hasAttribute(
              'data-announced-heading'
            )
        )
      ).toBe(false)
    })

    it('should announce a title set by a page effect', async () => {
      const browser = await next.browser('/page-with-title')
      await browser.elementById('page-with-effect-title').click()

      await retry(async () => {
        expect(await browser.eval(() => document.title)).toBe('Client title')
        expect(await getAnnouncerContent(browser)).toBe('Client title')
      })
    })

    it('should announce h1 changes', async () => {
      const browser = await next.browser('/page-with-h1')
      await browser.elementById('noop-layout-page-1').click()
      await check(() => getAnnouncerContent(browser), 'noop-layout/page-1')
    })

    it('should announce route changes when h1 changes inside an inner layout', async () => {
      const browser = await next.browser('/noop-layout/page-1')
      await browser.elementById('noop-layout-page-2').click()
      await check(() => getAnnouncerContent(browser), 'noop-layout/page-2')
    })
  })
})
