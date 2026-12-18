import { nextTestSetup } from 'e2e-utils'
import { createRouterAct } from 'router-act'
import type { Page } from 'playwright'

describe('interception-catchall-segment', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  const cases = [
    {
      name: 'catch-all',
      index: '/catchall',
      href: '/catchall/single',
      params: '["single"]',
    },
    {
      name: 'catch-all',
      index: '/catchall',
      href: '/catchall/double/double',
      params: '["double","double"]',
    },
    {
      name: 'optional catch-all',
      index: '/optional',
      href: '/optional/single',
      params: '["single"]',
    },
    {
      name: 'optional catch-all',
      index: '/optional',
      href: '/optional/double/double',
      params: '["double","double"]',
    },
    {
      // An optional catch-all also intercepts its parent URL. The modal then
      // has no segments; the interception marker must not leak into params.
      name: 'optional catch-all without segments',
      index: '/optional/single',
      href: '/optional',
      params: 'null',
    },
  ]

  it.each(cases)(
    'should intercept a soft navigation to a $name route ($href)',
    async ({ index, href, params }) => {
      let page!: Page
      const browser = await next.browser(index, {
        beforePageLoad(p: Page) {
          page = p
        },
      })
      const act = createRouterAct(page)

      // Survives a client navigation, but not a full page load.
      await browser.eval('window.__softNavigationMarker = true')

      // `act` fails the test if any router request responds with an error
      // status, e.g. a 500 from the interception rewrite.
      await act(async () => {
        await browser
          .elementByCss(`input[data-link-accordion="${href}"]`)
          .click()
        await browser.elementByCss(`a[href="${href}"]`).click()
      })

      expect(await browser.elementById('modal').text()).toBe(params)
      expect(await browser.eval('window.__softNavigationMarker')).toBe(true)
      expect(await browser.url()).toBe(new URL(href, next.url).href)
    }
  )

  it.each(cases)(
    'should render the full page on a hard load of a $name route ($href)',
    async ({ href, params }) => {
      const browser = await next.browser(href)
      expect(await browser.elementById('full-page').text()).toBe(params)
      expect(await browser.hasElementByCssSelector('#modal')).toBe(false)
    }
  )
})
