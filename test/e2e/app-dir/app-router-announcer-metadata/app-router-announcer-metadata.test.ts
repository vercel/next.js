import { nextTestSetup, type Playwright } from 'e2e-utils'
import { retry } from 'next-test-utils'
import type { Page } from 'playwright'
import { createRouterAct } from 'router-act'

describe('app-router-announcer-metadata', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  // Records every text the route announcer's live region shows, in order, so
  // the assertions also catch transient wrong announcements.
  async function startRecordingAnnouncements(browser: Playwright) {
    await retry(async () => {
      expect(
        await browser.eval(
          `!!document.getElementsByTagName('next-route-announcer')[0]?.shadowRoot?.childNodes[0]`
        )
      ).toBe(true)
    })

    await browser.eval(`(() => {
      const node = document.getElementsByTagName('next-route-announcer')[0]
        .shadowRoot.childNodes[0]
      const announcements = []
      window.__announcements = announcements
      new MutationObserver(() => {
        const text = node.textContent
        if (text && announcements[announcements.length - 1] !== text) {
          announcements.push(text)
        }
      }).observe(node, { childList: true, characterData: true, subtree: true })
    })()`)
  }

  async function getAnnouncements(browser: Playwright): Promise<string[]> {
    return browser.eval(`window.__announcements`)
  }

  it('should announce the templated metadata title instead of the h1', async () => {
    const browser = await next.browser('/')
    await startRecordingAnnouncements(browser)

    await browser.elementById('to-static').click()

    await retry(async () => {
      expect(await browser.eval('document.title')).toBe(
        'Static title | Announcer'
      )
      expect(await getAnnouncements(browser)).toEqual([
        'Static title | Announcer',
      ])
    })
  })

  it('should announce a title from generateMetadata once it has been applied', async () => {
    const browser = await next.browser('/')
    await startRecordingAnnouncements(browser)

    await browser.elementById('to-async').click()

    await retry(async () => {
      expect(await browser.eval('document.title')).toBe(
        'Async title | Announcer'
      )
      expect(await browser.elementByCss('h1').text()).toBe('Async heading')
      expect(await getAnnouncements(browser)).toEqual([
        'Async title | Announcer',
      ])
    }, 10_000)
  })

  it('should not announce a navigation between pages with identical titles', async () => {
    const browser = await next.browser('/same-a')
    await startRecordingAnnouncements(browser)

    await browser.elementById('to-same-b').click()
    await retry(async () => {
      expect(await browser.elementByCss('h1').text()).toBe('Same heading B')
      expect(await browser.eval('document.title')).toBe(
        'Same title | Announcer'
      )
    })

    // The next navigation's announcement is the checkpoint: the recording is
    // ordered, so anything announced for /same-b would appear before it.
    await browser.elementById('to-static').click()

    await retry(async () => {
      expect(await getAnnouncements(browser)).toEqual([
        'Static title | Announcer',
      ])
    })
  })

  // Prefetching is disabled in development.
  // @force-gate prefetching
  it('should announce the metadata title after a prefetched navigation', async () => {
    let page!: Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Page) {
        page = p
      },
    })
    const act = createRouterAct(page)
    await startRecordingAnnouncements(browser)

    // Prefetch the destination before navigating to it.
    await act(
      async () => {
        await browser
          .elementByCss('input[data-link-accordion="/prefetched"]')
          .click()
      },
      { includes: 'Prefetched heading' }
    )

    await browser.elementByCss('a[href="/prefetched"]').click()

    await retry(async () => {
      expect(await browser.eval('document.title')).toBe(
        'Prefetched title | Announcer'
      )
      expect(await getAnnouncements(browser)).toEqual([
        'Prefetched title | Announcer',
      ])
    })
  })
})
