import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe.each(['edge', 'nodejs'])(
  'dynamic-css-client-navigation next/dynamic %s',
  (runtime) => {
    const { next } = nextTestSetup({
      files: __dirname,
    })

    it(`should not remove style when navigating from static imported component to next/dynamic at runtime ${runtime}`, async () => {
      const browser = await next.browser(`/${runtime}`)
      await browser.elementByCss(`a[href="/${runtime}/next-dynamic"]`).click()

      await retry(async () => {
        expect(new URL(await browser.url()).pathname).toBe(
          `/${runtime}/next-dynamic`
        )
        expect(await browser.elementByCss('#red-button').text()).toBe(
          'Red Button'
        )
        const buttonBgColor = await browser
          .elementByCss('#red-button')
          .getComputedCss('background-color')
        expect(buttonBgColor).toBe('rgb(255, 0, 0)')
      })
    })

    it(`should not remove style when navigating from static imported component to next/dynamic with ssr: false at runtime ${runtime}`, async () => {
      const browser = await next.browser(`/${runtime}`)
      await browser
        .elementByCss(`a[href="/${runtime}/next-dynamic-ssr-false"]`)
        .click()

      await retry(async () => {
        expect(new URL(await browser.url()).pathname).toBe(
          `/${runtime}/next-dynamic-ssr-false`
        )
        expect(await browser.elementByCss('#red-button').text()).toBe(
          'Red Button'
        )
        const buttonBgColor = await browser
          .elementByCss('#red-button')
          .getComputedCss('background-color')
        expect(buttonBgColor).toBe('rgb(255, 0, 0)')
      })
    })
  }
)
