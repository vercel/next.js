import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('route-load-cancel', () => {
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

  it('should not cancel later navigations after an overlapping one was cancelled', async () => {
    const browser = await next.browser('/page2')
    const result = await browser.eval(`(async function() {
      const router = window.next.router
      await router.push('/')

      const errors = []
      router.events.on('routeChangeError', (_err, url) => errors.push(url))

      const overlapping = await Promise.all([
        router.replace('/?a=1', undefined, { shallow: true }),
        router.replace('/?a=2', undefined, { shallow: true }),
      ])

      const later = [await router.push('/page2'), await router.push('/')]
      return { overlapping, later, errors }
    })()`)

    expect(result).toEqual({
      overlapping: [false, true],
      later: [true, true],
      errors: ['/?a=1'],
    })
  })
})
