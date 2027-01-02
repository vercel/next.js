import { nextTestSetup } from 'e2e-utils'

describe('streamed-not-found-recoverable-error', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('does not report a page error when navigating away from a directly loaded streamed 404', async () => {
    const pageErrors: Error[] = []
    const browser = await next.browser('/streamed/missing', {
      beforePageLoad(page) {
        page.on('pageerror', (error) => pageErrors.push(error))
      },
    })

    expect(await browser.waitForElementByCss('#not-found').text()).toBe(
      'Page not found'
    )
    await browser.eval(() => {
      document.documentElement.dataset.originalDocument = 'true'
    })

    await browser.elementByCss('#home-link').click()

    expect(await browser.waitForElementByCss('#home').text()).toBe('Home')
    expect(
      await browser.eval(
        () => document.documentElement.dataset.originalDocument
      )
    ).toBe('true')
    expect(pageErrors).toEqual([])
  })
})
