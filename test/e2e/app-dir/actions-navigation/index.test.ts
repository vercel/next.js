import { nextTestSetup } from 'e2e-utils'
import { check, retry } from 'next-test-utils'

describe('app-dir action handling', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('should handle actions correctly after navigation / redirection events', async () => {
    const browser = await next.browser('/')

    await browser.elementByCss('#middleware-redirect').click()

    expect(await browser.elementByCss('#form').text()).not.toContain(
      'Loading...'
    )

    await browser.elementByCss('#submit').click()

    await check(() => {
      return browser.elementByCss('#form').text()
    }, /Loading.../)

    await retry(async () => {
      expect(await browser.elementByCss('#form').text()).not.toContain(
        'Loading...'
      )

      expect(await browser.elementByCss('#result').text()).toContain(
        'RESULT FROM SERVER ACTION'
      )
    }, 10_000)
  })

  it('should handle actions correctly after following a relative link', async () => {
    const browser = await next.browser('/nested-folder/products')

    await browser.elementByCss('a').click()

    await browser.elementByCss('#submit').click()

    await retry(async () => {
      expect(await browser.elementById('result').text()).toBe('Added to cart!')
    })
  })
})
