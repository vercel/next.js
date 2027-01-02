import { nextTestSetup } from 'e2e-utils'

describe('router-unmount-after-navigation', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('should not break the document that the window has moved on to', async () => {
    const browser = await next.browser('/')
    const iframe = await browser.elementByCss('iframe')
    const frame = await iframe.contentFrame()
    await frame.getByText('ready').waitFor()

    await browser.eval(`document.querySelector('iframe').src = '/second'`)
    const link = frame.getByRole('link', { name: 'third' })
    await link.waitFor()

    await browser.eval('window.failFirstDocument()')

    await link.click()
    expect(await frame.locator('#third').innerText()).toBe('third')
  })
})
