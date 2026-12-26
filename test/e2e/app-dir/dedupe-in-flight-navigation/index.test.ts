import { nextTestSetup } from '../../../lib/e2e-utils'
import { retry } from '../../../lib/next-test-utils'

describe('dedupe-in-flight-navigation', () => {
  const { next } = nextTestSetup({ files: __dirname })

  it('deduplicates repeated Link clicks while navigation is in flight', async () => {
    const slowRscRequests: string[] = []
    const browser = await next.browser('/', {
      beforePageLoad(page) {
        page.on('request', (req) => {
          const url = new URL(req.url())
          if (url.pathname === '/slow' && url.searchParams.has('_rsc')) {
            slowRscRequests.push(req.url())
          }
        })
      },
    })

    const link = await browser.elementById('slow-link')
    await link.click()
    await link.click()
    await link.click()

    await retry(async () => {
      expect(await browser.elementById('slow-page').text()).toBe('Slow Page')
    })

    expect(slowRscRequests).toHaveLength(1)
  })

  it('deduplicates repeated router.push calls while navigation is in flight', async () => {
    const slowRscRequests: string[] = []
    const browser = await next.browser('/', {
      beforePageLoad(page) {
        page.on('request', (req) => {
          const url = new URL(req.url())
          if (url.pathname === '/slow' && url.searchParams.has('_rsc')) {
            slowRscRequests.push(req.url())
          }
        })
      },
    })

    const button = await browser.elementById('push-slow')
    await button.click()
    await button.click()
    await button.click()

    await retry(async () => {
      expect(await browser.elementById('slow-page').text()).toBe('Slow Page')
    })

    expect(slowRscRequests).toHaveLength(1)
  })

  it('still preempts when navigating to a different URL', async () => {
    const browser = await next.browser('/')

    const slowLink = await browser.elementById('slow-link')
    await slowLink.click()
    await slowLink.click()

    const otherLink = await browser.elementById('other-link')
    await otherLink.click()

    await retry(async () => {
      expect(await browser.elementById('other-page').text()).toBe('Other Page')
    })

    // Wait long enough for the superseded /slow response to settle and verify
    // it does not overwrite /other.
    await new Promise((resolve) => setTimeout(resolve, 2000))
    expect(await browser.elementById('other-page').text()).toBe('Other Page')
  })

  it('does not dedupe when navigateType differs', async () => {
    const slowRscRequests: string[] = []
    const browser = await next.browser('/', {
      beforePageLoad(page) {
        page.on('request', (req) => {
          const url = new URL(req.url())
          if (url.pathname === '/slow' && url.searchParams.has('_rsc')) {
            slowRscRequests.push(req.url())
          }
        })
      },
    })

    await (await browser.elementById('push-slow')).click()
    await (await browser.elementById('replace-slow')).click()

    await retry(async () => {
      expect(await browser.elementById('slow-page').text()).toBe('Slow Page')
    })

    expect(slowRscRequests).toHaveLength(2)
  })
})
