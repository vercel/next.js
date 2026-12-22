import cheerio from 'cheerio'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('cache-components-not-found-ssr', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
  })

  it('serves known static params with 200', async () => {
    const res = await next.fetch('/errors/130')
    expect(res.status).toBe(200)
    const $ = cheerio.load(await res.text())
    expect($('html').attr('lang')).toBe('en')
    expect($('#error-page').text()).toBe('Error 130 details')
  })

  it('server-renders the root not-found boundary and layout attributes for on-demand dynamic notFound()', async () => {
    const res = await next.fetch('/errors/999999')
    expect(res.status).toBe(404)

    if (!isNextDev) {
      expect(res.headers.get('x-next-prelude-metadata')).toBeNull()
      const html = await res.text()
      expect(html).not.toContain('id="__next_error__"')

      const $ = cheerio.load(html)
      expect($('html').attr('lang')).toBe('en')
      expect($('html').attr('dir')).toBe('ltr')
      expect($('head meta[name="robots"]').attr('content')).toBe('noindex')
      expect($('head title').text()).toBe('Custom 404 Title | Site')
      expect($('head meta[name="description"]').attr('content')).toBe(
        'Custom 404 Description'
      )
      expect($('#not-found-heading').text()).toBe('Root Not Found UI')
      expect($('#back-home').attr('href')).toBe('/')
      expect($('#root-header').length).toBe(1)
    }
  })

  if (!isNextDev) {
    it('renders visible 404 recovery UI when JavaScript is disabled', async () => {
      const browser = await next.browser('/errors/999999', {
        disableJavaScript: true,
        waitHydration: false,
      })

      expect(await browser.elementByCss('html').getAttribute('id')).toBeNull()
      expect(await browser.elementByCss('html').getAttribute('lang')).toBe('en')
      expect(await browser.elementByCss('html').getAttribute('dir')).toBe('ltr')
      expect(await browser.elementByCss('#not-found-heading').text()).toBe(
        'Root Not Found UI'
      )
      expect(
        await browser.elementByCss('#back-home').getAttribute('href')
      ).toBe('/')
    })
  }

  it('hydrates cleanly and supports client-side navigation away from the server-rendered 404', async () => {
    const browser = await next.browser('/errors/999999', {
      pushErrorAsConsoleLog: true,
    })

    expect(await browser.elementByCss('#not-found-heading').text()).toBe(
      'Root Not Found UI'
    )

    if (!isNextDev) {
      // Verify no React hydration/runtime errors were logged (ignore expected
      // browser network 404 log).
      const logs = await browser.log()
      const unexpectedErrors = logs.filter(
        (log) =>
          log.source === 'error' &&
          !log.message.includes('status of 404') &&
          !log.message.includes('404 (Not Found)')
      )
      expect(unexpectedErrors).toEqual([])
    }

    // Mutate root layout client state and set a window marker to verify a soft
    // client navigation back to `/`.
    await browser.eval('window.__notFoundHydrated = true')
    await browser.elementByCss('#inc-counter').click()
    await retry(async () => {
      expect(await browser.elementByCss('#layout-counter').text()).toBe('1')
    })

    await browser.elementByCss('#back-home').click()
    await retry(async () => {
      expect(await browser.elementByCss('#home-page h1').text()).toBe('Home')
    })
    expect(await browser.eval('window.__notFoundHydrated')).toBe(true)
    expect(await browser.elementByCss('#layout-counter').text()).toBe('1')

    // Navigating to a valid dynamic param from the 404 page also works cleanly.
    const browser2 = await next.browser('/errors/999999')
    await browser2.elementByCss('#go-valid').click()
    await retry(async () => {
      expect(await browser2.elementByCss('#error-page').text()).toBe(
        'Error 130 details'
      )
    })
  })

  it('server-renders the nearest nested not-found boundary inside its layouts', async () => {
    const res = await next.fetch('/docs/missing')
    expect(res.status).toBe(404)

    if (!isNextDev) {
      const html = await res.text()
      expect(html).not.toContain('id="__next_error__"')

      const $ = cheerio.load(html)
      expect($('html').attr('lang')).toBe('en')
      expect($('head title').text()).toBe('Docs Not Found | Site')
      expect($('#docs-nav').text()).toBe('Docs Shell')
      expect($('#docs-not-found h1').text()).toBe('Missing doc')
      expect($('#docs-back-home').attr('href')).toBe('/')
    }

    const browser = await next.browser('/docs/missing')
    expect(await browser.elementByCss('#docs-not-found h1').text()).toBe(
      'Missing doc'
    )
    await browser.elementByCss('#docs-back-home').click()
    await retry(async () => {
      expect(await browser.elementByCss('#home-page h1').text()).toBe('Home')
    })
  })

  it('escalates to an enclosing boundary when a layout calls notFound() above a nested not-found.tsx', async () => {
    const res = await next.fetch('/escalate/child')
    expect(res.status).toBe(404)

    if (!isNextDev) {
      const html = await res.text()
      expect(html).not.toContain('id="__next_error__"')

      const $ = cheerio.load(html)
      expect($('html').attr('lang')).toBe('en')
      expect($('#not-found-heading').text()).toBe('Root Not Found UI')
      expect($('#child-not-found').length).toBe(0)
    }
  })
})
