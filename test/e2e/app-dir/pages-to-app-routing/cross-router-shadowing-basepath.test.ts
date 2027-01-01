import { join } from 'path'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { warmUpRoute } from './test-utils'

// The same cross-router navigation must still reach the App Router page when
// the app is served under a `basePath`.
describe('pages-to-app-routing with cross-router shadowing under basePath', () => {
  const { next } = nextTestSetup({
    files: join(__dirname, 'fixtures', 'cross-router-shadowing-basepath'),
  })

  it('should client-navigate to the app route, not the shadowing pages dynamic route', async () => {
    await warmUpRoute(next, '/base/en/some-page')

    const browser = await next.browser('/base/en/some-page')
    expect(await browser.elementByCss('#page-title').text()).toBe(
      'Pages Some Page: en'
    )

    await browser.elementByCss('#to-locale-about-link').click()

    await retry(async () => {
      expect(await browser.url()).toContain('/base/en/about')
      expect(await browser.elementByCss('#page-title').text()).not.toBe(
        'Pages Some Page: en'
      )
    }, 15000)

    expect(await browser.elementByCss('#page-title').text()).toBe(
      'App About: en'
    )
  })
})
