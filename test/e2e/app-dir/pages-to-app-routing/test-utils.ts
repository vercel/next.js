import { join } from 'path'
import { nextTestSetup, type NextInstance } from 'e2e-utils'
import { retry } from 'next-test-utils'

// In dev the first request to a not-yet-registered dynamic route can return a
// transient 404 (a cold-start race, observed flaking in CI). Warm the route up
// with a direct request before driving the browser so the navigation is
// deterministic.
export async function warmUpRoute(next: NextInstance, pathname: string) {
  await retry(async () => {
    const res = await next.fetch(pathname)
    expect(res.status).toBe(200)
  })
}

// The shadowing pages route can also be a catch-all. `/en` and `/en/about` are
// App Router pages (`app/[lang]` and `app/[lang]/about`), but a Pages Router
// catch-all matches them too. A catch-all absorbs a variable number of
// segments, so these variants exercise both a single-segment (`/en`) and a
// multi-segment (`/en/about`) target. The optional catch-all (`[[...slug]]`)
// additionally owns `/`.
export function testCatchAllShadowing(variant: { label: string; dir: string }) {
  describe(`pages-to-app-routing with cross-router shadowing via a ${variant.label}`, () => {
    const { next } = nextTestSetup({
      files: join(__dirname, 'fixtures', variant.dir),
    })

    it('should client-navigate to a single-segment app route shadowed by the pages catch-all', async () => {
      await warmUpRoute(next, '/')

      const browser = await next.browser('/')
      expect(await browser.elementByCss('#page-title').text()).toBe(
        'Pages Home'
      )

      await browser.elementByCss('#to-lang-link').click()

      await retry(async () => {
        expect(await browser.url()).toContain('/en')
        expect(await browser.elementByCss('#page-title').text()).not.toBe(
          'Pages Home'
        )
      }, 15000)

      expect(await browser.elementByCss('#page-title').text()).toBe(
        'App Lang: en'
      )
    })

    it('should client-navigate to a multi-segment app route shadowed by the pages catch-all', async () => {
      const browser = await next.browser('/')
      expect(await browser.elementByCss('#page-title').text()).toBe(
        'Pages Home'
      )

      await browser.elementByCss('#to-lang-about-link').click()

      await retry(async () => {
        expect(await browser.url()).toContain('/en/about')
        expect(await browser.elementByCss('#page-title').text()).not.toBe(
          'Pages Home'
        )
      }, 15000)

      expect(await browser.elementByCss('#page-title').text()).toBe(
        'App About: en'
      )
    })
  })
}
