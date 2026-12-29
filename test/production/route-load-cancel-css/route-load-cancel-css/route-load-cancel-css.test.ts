import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('route cancel via CSS', () => {
  const { next } = nextTestSetup({ files: __dirname })

  it('should cancel slow page loads on re-navigation', async () => {
    const browser = await next.browser('/')
    await browser.eval(`(function() {
      window.routeChangeStarted = false
      window.next.router.events.on('routeChangeStart', function(url) {
        if (url === '/page1') {
          window.routeChangeStarted = true
        }
      })
    })()`)

    await browser.elementByCss('#link-1').click()
    await browser.waitForCondition('window.routeChangeStarted === true')
    await browser.elementByCss('#link-2').click()

    await retry(async () => {
      const text = await browser.elementByCss('#page-text').text()
      expect(text).toMatch(/2/)
      expect(await browser.eval('window.routeCancelled')).toBe('yes')
    })
  })
})
