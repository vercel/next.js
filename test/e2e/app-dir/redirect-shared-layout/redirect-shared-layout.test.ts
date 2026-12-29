import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('redirect from a layout shared with its destination', () => {
  const { next } = nextTestSetup({ files: __dirname })

  it('renders the destination after a client navigation', async () => {
    const browser = await next.browser('/')
    await browser.elementByCss('a').click()

    await retry(async () => {
      expect(await browser.elementById('destination').text()).toBe(
        'Second level'
      )
    })
    expect(new URL(await browser.url()).pathname).toBe('/test/1/1')
  })
})
