import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('next-dynamic-preload-method', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  describe.each([
    ['App Router', '/app-preload'],
    ['Pages Router', '/pages-preload'],
  ])('%s', (_, pathname) => {
    it('does not load an ssr: false module when preloaded on the server', async () => {
      const $ = await next.render$(pathname)
      expect($('#ssr-false-loaded-on-server').text()).toBe('false')
    })

    it('loads the module once and reuses the load when rendering', async () => {
      const browser = await next.browser(pathname)

      expect(await browser.elementByCss('#preload-type').text()).toBe(
        'function'
      )
      expect(await browser.eval('window.__loadCount ?? 0')).toBe(0)

      await browser.elementByCss('#preload').click()
      // `preload()` resolves to `undefined`.
      expect(await browser.waitForElementByCss('#preloaded').text()).toBe(
        'undefined'
      )
      expect(await browser.eval('window.__loadCount')).toBe(1)

      await browser.elementByCss('#mount').click()
      await retry(async () => {
        expect(await browser.elementByCss('#loaded').text()).toBe('loaded')
      })
      // The Pages Router renders a preloaded component synchronously. The App
      // Router uses `React.lazy`, which may briefly suspend even after the
      // module has loaded.
      if (pathname === '/pages-preload') {
        expect(await browser.eval('window.__sawFallback')).toBe(false)
      }
      expect(await browser.eval('window.__loadCount')).toBe(1)
    })

    it('rejects every call with the error of a single failed load', async () => {
      const browser = await next.browser(pathname)

      await browser.elementByCss('#preload-failing').click()
      await retry(async () => {
        expect(await browser.elementByCss('#error').text()).toBe('boom,boom')
      })
      expect(await browser.eval('window.__failCount')).toBe(1)
    })

    it('rejects when the loader throws synchronously', async () => {
      const browser = await next.browser(pathname)

      await browser.elementByCss('#preload-throws-sync').click()
      await retry(async () => {
        expect(await browser.elementByCss('#sync-error').text()).toBe(
          'sync boom'
        )
      })
    })

    it('preloads an ssr: false component on the client', async () => {
      const browser = await next.browser(pathname)

      await browser.elementByCss('#preload-ssr-false').click()
      await browser.waitForElementByCss('#ssr-false-preloaded')
      await browser.elementByCss('#mount-ssr-false').click()
      await retry(async () => {
        expect(await browser.elementByCss('#ssr-false-loaded').text()).toBe(
          'ssr false loaded'
        )
      })
    })

    it('keeps the state of a component that was not preloaded across parent re-renders', async () => {
      const browser = await next.browser(pathname)

      await browser.elementByCss('#show-counter').click()
      await browser.waitForElementByCss('#counter')
      await browser.elementByCss('#counter').click()
      await retry(async () => {
        expect(await browser.elementByCss('#counter').text()).toBe('1')
      })

      await browser.elementByCss('#rerender').click()
      await retry(async () => {
        expect(await browser.elementByCss('#rerender').text()).toBe(
          'rerender 1'
        )
      })
      expect(await browser.elementByCss('#counter').text()).toBe('1')
    })
  })

  it('Pages Router: retry re-runs a loader that failed when preloaded', async () => {
    const browser = await next.browser('/pages-preload')

    await browser.elementByCss('#preload-retry').click()
    await retry(async () => {
      expect(await browser.elementByCss('#retry-error').text()).toBe(
        'first attempt fails'
      )
    })

    await browser.elementByCss('#mount-retry').click()
    await browser.waitForElementByCss('#retry')
    await browser.elementByCss('#retry').click()
    await retry(async () => {
      expect(await browser.elementByCss('#retry-loaded').text()).toBe(
        'retry loaded'
      )
    })
  })
})
