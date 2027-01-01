import { join } from 'path'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { warmUpRoute } from './test-utils'

// Regression test for https://github.com/vercel/next.js/issues/74696.
//
// Route structure:
//
// ```
//   app/[locale]/about/page.tsx         -> App Router
//   pages/[locale]/some-page/index.tsx  -> Pages Router (start page)
//   pages/[locale]/[category]/index.tsx -> Pages Router (matches /en/about)
// ```
//
// `/en/about` is served by the App Router page `app/[locale]/about` even though
// the Pages Router dynamic route `pages/[locale]/[category]` also matches it:
// the more specific static `about` segment wins, the same way `/en/some-page`
// is served by `some-page` rather than `[category]`. A hard reload of
// `/en/about` renders the App Router page. A client-side navigation to it from
// a Pages Router page must reach that same App Router page, not the Pages
// Router `[category]` route.
//
// All three pages expose a `#page-title` element with distinct text, so the
// rendered route is asserted directly on that text.
describe('pages-to-app-routing with cross-router shadowing', () => {
  const { next } = nextTestSetup({
    files: join(__dirname, 'fixtures', 'cross-router-shadowing'),
  })

  it('should client-navigate to the app route, not the shadowing pages dynamic route', async () => {
    await warmUpRoute(next, '/en/some-page')

    const browser = await next.browser('/en/some-page')
    expect(await browser.elementByCss('#page-title').text()).toBe(
      'Pages Some Page: en'
    )

    await browser.elementByCss('#to-locale-about-link').click()

    // Wait until the navigation has committed (the URL reflects the target and
    // the title is no longer the start page). In dev the conflicting route is
    // compiled on demand, so this can take a few seconds.
    await retry(async () => {
      expect(await browser.url()).toContain('/en/about')
      expect(await browser.elementByCss('#page-title').text()).not.toBe(
        'Pages Some Page: en'
      )
    }, 15000)

    expect(await browser.elementByCss('#page-title').text()).toBe(
      'App About: en'
    )
  })

  it('should render the app route on a hard reload of the same URL', async () => {
    const browser = await next.browser('/en/about')

    expect(await browser.elementByCss('#page-title').text()).toBe(
      'App About: en'
    )
  })

  it('should still client-navigate to a real pages dynamic route (no spurious hard navigation)', async () => {
    const browser = await next.browser('/en/some-page')
    expect(await browser.elementByCss('#page-title').text()).toBe(
      'Pages Some Page: en'
    )

    await browser.elementByCss('#to-category-link').click()

    await retry(async () => {
      expect(await browser.url()).toContain('/en/products')
      expect(await browser.elementByCss('#page-title').text()).not.toBe(
        'Pages Some Page: en'
      )
    }, 15000)

    // `/en/products` is owned by the Pages Router `[category]` route, not an
    // app route, so this navigation must stay a client-side navigation within
    // the Pages Router rather than hard-navigate.
    expect(await browser.elementByCss('#page-title').text()).toBe(
      'Pages Category: products (en)'
    )
  })
})
