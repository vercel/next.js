import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import type * as Playwright from 'playwright'
import { createRouterAct } from 'router-act'

// Pages and app routes whose file-system names contain non-ASCII characters.
// Browsers request these paths percent-encoded, while Next.js knows the routes
// by their decoded names. https://github.com/vercel/next.js/issues/10084
describe('non-ascii-routes', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
  })

  const routes = [
    ['/тест', 'pages static тест'],
    ['/тест-блог/привет', 'pages dynamic привет'],
    ['/pages-ssg/привет', 'pages prerendered привет'],
    ['/приложение', 'app static приложение'],
    ['/приложение-блог/привет', 'app dynamic привет'],
    ['/app-ssg/привет', 'app prerendered привет'],
  ] as const

  it.each(routes)('should render %s', async (pathname, text) => {
    const $ = await next.render$(encodeURI(pathname))
    expect($('#page').text()).toBe(text)
  })

  it('should not decode an encoded slash into a path separator', async () => {
    // Sanity check: the page exists at the unencoded path.
    const $ = await next.render$('/neg/a/b')
    expect($('#page').text()).toBe('pages neg a/b')

    const res = await next.fetch('/neg/a%2Fb')
    expect(res.status).toBe(404)
  })

  describe.each(['pages-links', 'app-links'])(
    'client navigation from /%s',
    (from) => {
      const targets = routes.filter(([, text]) =>
        text.startsWith(from === 'pages-links' ? 'pages' : 'app')
      )
      const ids = ['to-static', 'to-dynamic', 'to-prerendered']

      it.each(targets.map(([pathname, text], i) => [pathname, text, ids[i]]))(
        'should navigate to %s',
        async (_pathname, text, id) => {
          const browser = await next.browser(`/${from}`)
          // Marks the page so we can tell a client navigation from a reload.
          await browser.eval('window.__beforeNav = true')
          await browser.elementByCss(`#${id}`).click()
          await retry(async () => {
            expect(await browser.elementByCss('#page').text()).toBe(text)
          })
          expect(await browser.eval('window.__beforeNav')).toBe(true)
        }
      )
    }
  )

  // Prefetching is disabled in development.
  if (!isNextDev) {
    it.each([
      ['/приложение', 'app static приложение', 'app static приложение'],
      ['/app-ssg/привет', 'app prerendered', 'app prerendered привет'],
    ])(
      'should prefetch %s and navigate without a request',
      async (href, prefetched, text) => {
        let page: Playwright.Page
        const browser = await next.browser('/app-prefetch', {
          beforePageLoad(p: Playwright.Page) {
            page = p
          },
        })
        const act = createRouterAct(page)

        await act(
          async () => {
            await browser
              .elementByCss(`input[data-link-accordion="${href}"]`)
              .click()
            await browser.elementByCss(`a[href="${href}"]`)
          },
          { includes: prefetched }
        )

        await act(async () => {
          await browser.elementByCss(`a[href="${href}"]`).click()
        }, 'no-requests')

        expect(await browser.elementByCss('#page').text()).toBe(text)
      }
    )
  }
})
