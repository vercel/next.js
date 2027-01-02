import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('use-cache-form-action-reload', () => {
  const { next, isNextDeploy } = nextTestSetup({
    files: __dirname,
  })

  if (isNextDeploy) {
    it('skipped on deploy', () => {})
    return
  }

  describe.each([
    { path: '/inline', expectedResult: 'captured + hello' },
    { path: '/file', expectedResult: 'file + hello' },
  ])('$path', ({ path, expectedResult }) => {
    it('reuses cache across reload after direct SSR load', async () => {
      const browser = await next.browser(path)

      await browser.elementByCss('#reset-cache').click()
      await retry(async () => {
        expect(await browser.elementByCss('#execution-count').text()).toBe('0')
      })

      await browser.elementByCss('#submit-cached').click()
      await retry(async () => {
        expect(await browser.elementByCss('#submission-count').text()).toBe('1')
        expect(
          await browser
            .elementByCss('#submit-cached')
            .getAttribute('data-pending')
        ).toBe('false')
      })

      await browser.elementByCss('#rerender-page').click()
      await retry(async () => {
        expect(await browser.elementByCss('#execution-count').text()).toBe('1')
        expect(await browser.elementByCss('#result').text()).toBe(
          expectedResult
        )
        expect(await browser.elementByCss('#entries').text()).toBe(
          '[["message","hello"]]'
        )
      })

      await browser.refresh()

      await browser.elementByCss('#submit-cached').click()
      await retry(async () => {
        expect(await browser.elementByCss('#submission-count').text()).toBe('1')
        expect(
          await browser
            .elementByCss('#submit-cached')
            .getAttribute('data-pending')
        ).toBe('false')
      })

      await browser.elementByCss('#rerender-page').click()
      await retry(async () => {
        expect(await browser.elementByCss('#result').text()).toBe(
          expectedResult
        )
      })
      expect(await browser.elementByCss('#execution-count').text()).toBe('1')
    })

    it('reuses cache across reload after client navigation', async () => {
      const browser = await next.browser('/')
      await browser.elementByCss(`a[href="${path}"]`).click()
      await browser.waitForElementByCss('#submit-cached')

      await browser.elementByCss('#reset-cache').click()
      await retry(async () => {
        expect(await browser.elementByCss('#execution-count').text()).toBe('0')
      })

      await browser.elementByCss('#submit-cached').click()
      await retry(async () => {
        expect(await browser.elementByCss('#submission-count').text()).toBe('1')
        expect(
          await browser
            .elementByCss('#submit-cached')
            .getAttribute('data-pending')
        ).toBe('false')
      })

      await browser.elementByCss('#rerender-page').click()
      await retry(async () => {
        expect(await browser.elementByCss('#execution-count').text()).toBe('1')
        expect(await browser.elementByCss('#entries').text()).toBe(
          '[["message","hello"]]'
        )
      })

      await browser.refresh()

      await browser.elementByCss('#submit-cached').click()
      await retry(async () => {
        expect(await browser.elementByCss('#submission-count').text()).toBe('1')
        expect(
          await browser
            .elementByCss('#submit-cached')
            .getAttribute('data-pending')
        ).toBe('false')
      })

      await browser.elementByCss('#rerender-page').click()
      await retry(async () => {
        expect(await browser.elementByCss('#result').text()).toBe(
          expectedResult
        )
      })
      expect(await browser.elementByCss('#execution-count').text()).toBe('1')
    })

    it('reuses cache across reload with JavaScript disabled', async () => {
      const browser = await next.browser(path, { disableJavaScript: true })

      await browser.elementByCss('#reset-cache').click()
      await retry(async () => {
        expect(await browser.elementByCss('#execution-count').text()).toBe('0')
      })

      await browser.elementByCss('#submit-cached').click()
      await retry(async () => {
        expect(await browser.elementByCss('#execution-count').text()).toBe('1')
        expect(await browser.elementByCss('#entries').text()).toBe(
          '[["message","hello"]]'
        )
      })

      await browser.refresh()

      await browser.elementByCss('#submit-cached').click()
      await retry(async () => {
        expect(await browser.elementByCss('#result').text()).toBe(
          expectedResult
        )
      })
      expect(await browser.elementByCss('#execution-count').text()).toBe('1')
    })
  })
})
