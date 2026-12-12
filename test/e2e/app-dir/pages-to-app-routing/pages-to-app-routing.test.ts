import { join } from 'path'
import { nextTestSetup } from 'e2e-utils'
import { warmUpRoute } from './test-utils'

describe('pages-to-app-routing', () => {
  const { next } = nextTestSetup({
    files: join(__dirname, 'fixtures', 'default'),
  })

  it('should client-navigate from a pages route to an app route', async () => {
    await warmUpRoute(next, '/abc')

    const browser = await next.browser('/abc')
    expect(await browser.elementByCss('#params').text()).toBe(
      'Params: {"slug":"abc"}'
    )

    await browser
      .elementByCss('#to-about-link')
      .click()
      .waitForElementByCss('#app-page')

    expect(await browser.elementByCss('#app-page').text()).toBe('About')
  })
})
