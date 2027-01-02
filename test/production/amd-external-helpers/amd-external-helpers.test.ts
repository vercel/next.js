import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('amd-external-helpers', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('keeps an AMD module working when SWC needs a helper', async () => {
    expect(next.cliOutput).not.toContain('Attempted import error')

    const browser = await next.browser('/')
    await retry(async () => {
      expect(await browser.elementByCss('#result').text()).toBe('object')
    })
  })
})
