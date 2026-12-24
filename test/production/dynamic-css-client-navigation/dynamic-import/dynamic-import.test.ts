import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe.each(['edge', 'nodejs'])(
  'dynamic-css-client-navigation dynamic import %s',
  (runtime) => {
    const { next } = nextTestSetup({
      files: __dirname,
    })

    it(`should not remove style when navigating from static imported component to dynamic import at runtime ${runtime}`, async () => {
      const browser = await next.browser(`/${runtime}`)
      const linkSelector = `a[href="/${runtime}/dynamic-import"]`
      await browser.elementByCss(linkSelector).click()

      await retry(async () => {
        expect(await browser.hasElementByCssSelector(linkSelector)).toBe(false)
      })

      expect(await browser.waitForElementByCss('#red-button').text()).toBe(
        'Red Button'
      )

      const buttonBgColor = await browser
        .elementByCss('#red-button')
        .getComputedCss('background-color')

      expect(buttonBgColor).toBe('rgb(255, 0, 0)')
    })
  }
)
