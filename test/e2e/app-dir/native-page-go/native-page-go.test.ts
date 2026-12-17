import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import type * as Playwright from 'playwright'
import { createRouterAct } from 'router-act'

// Native `page.go` is rejected in adapter builds (the Rust page endpoint
// emits a build error there), and Vercel deployments build through the
// adapter path, hence `!deploy`. Cache Components is supported: the stub's
// `force-dynamic` segment config keeps Go pages out of the static
// prerender.
// @force-gate turbopack && !deploy
describe('native-page-go', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: {
      WATCHPACK_POLLING: '50',
      TURBO_ENGINE_IGNORE_DIRTY: '1',
      TURBO_ENGINE_SNAPSHOT_IDLE_TIMEOUT_MILLIS: '1000',
      TURBO_ENGINE_SNAPSHOT_MIN_ACTIVE_TIME_MILLIS: '0',
    },
  })
  const coldGoBuildTimeout = 180_000

  it(
    'serves a Go page inside the TSX root layout',
    async () => {
      const response = await next.fetch('/go', {
        headers: { 'x-go-page': 'hello' },
      })
      expect(response.status).toBe(200)
      const html = await response.text()
      expect(html).toContain('data-tsx-root="layout"')
      expect(html).toContain('data-go-page="root"')
      expect(html).toContain('go-page:root')
      expect(html).toContain('go-header:hello')
      // Parallel-slot Go page (@modal) rendered through the TSX segment layout.
      expect(html).toContain('data-go-page="slot"')
      expect(html).toContain('go-modal:slot')
    },
    coldGoBuildTimeout
  )

  it(
    'passes dynamic params and search params to the Go page',
    async () => {
      const response = await next.fetch('/go/abc%20def?q=x%20y')
      expect(response.status).toBe(200)
      const html = await response.text()
      expect(html).toContain('data-go-page="dynamic"')
      expect(html).toContain('id:abc def')
      expect(html).toContain('q:x y')
      expect(html).toContain('data-tsx-root="layout"')
    },
    coldGoBuildTimeout
  )

  it(
    'hydrates the TSX layout counter on a Go page without mismatches',
    async () => {
      await next.fetch('/go')
      const browser = await next.browser('/go', {
        pushErrorAsConsoleLog: true,
      })
      await retry(async () => {
        expect(await browser.elementByCss('[data-go-page]').text()).toContain(
          'go-page:root'
        )
      }, 30_000)
      await retry(async () => {
        expect(await browser.elementByCss('button').text()).toMatch(
          /count:\s*0/
        )
      }, 30_000)
      await browser.elementByCss('button').click()
      await retry(async () => {
        expect(await browser.elementByCss('button').text()).toMatch(
          /count:\s*1/
        )
      }, 30_000)

      const logs = await browser.log()
      expect(
        logs.filter((log) =>
          /hydrat.*(mismatch|failed|error)|did not match|does not match|react error #(418|423|425)/i.test(
            log.message
          )
        )
      ).toEqual([])
    },
    coldGoBuildTimeout
  )

  it(
    'navigates client-side from a TSX page to a Go page, preserving layout state',
    async () => {
      await next.fetch('/go')
      let page: Playwright.Page
      const browser = await next.browser('/', {
        pushErrorAsConsoleLog: true,
        beforePageLoad(p: Playwright.Page) {
          page = p
        },
      })
      const act = createRouterAct(page)
      await retry(async () => {
        expect(await browser.elementByCss('button').text()).toMatch(
          /count:\s*0/
        )
      }, 30_000)
      await browser.elementByCss('button').click()
      await retry(async () => {
        expect(await browser.elementByCss('button').text()).toMatch(
          /count:\s*1/
        )
      }, 30_000)

      const toggle = await browser.elementByCss(
        'input[data-link-accordion="/go"]'
      )
      await act(async () => {
        await toggle.click()
      }, 'no-requests')
      await act(async () => {
        await (await browser.elementByCss('a[href="/go"]')).click()
      })
      await retry(async () => {
        expect(await browser.elementByCss('[data-go-page]').text()).toContain(
          'go-page:root'
        )
      }, 30_000)
      // The TSX root layout (and its counter state) is preserved.
      expect(await browser.elementByCss('[data-tsx-root]').text()).toBe(
        'TSX Root Layout'
      )
      expect(await browser.elementByCss('button').text()).toMatch(/count:\s*1/)
    },
    coldGoBuildTimeout
  )

  it(
    'returns 500 for a panicking Go page and keeps serving afterwards',
    async () => {
      const crashed = await next.fetch('/go?go=panic')
      expect(crashed.status).toBe(500)
      const after = await next.fetch('/go')
      expect(after.status).toBe(200)
      expect(await after.text()).toContain('go-page:root')
    },
    coldGoBuildTimeout
  )

  it(
    'intercepts /photo/[id] navigation with a Go page, direct load stays TSX',
    async () => {
      const direct = await next.fetch('/photo/42')
      expect(direct.status).toBe(200)
      const directHtml = await direct.text()
      expect(directHtml).toMatch(/TSX Photo\s*(<!-- -->)?42/)
      expect(directHtml).not.toContain('intercepted-photo:')

      await next.fetch('/')
      let page: Playwright.Page
      const browser = await next.browser('/', {
        pushErrorAsConsoleLog: true,
        beforePageLoad(p: Playwright.Page) {
          page = p
        },
      })
      const act = createRouterAct(page)
      const toggle = await browser.elementByCss(
        'input[data-link-accordion="/photo/42"]'
      )
      await act(async () => {
        await toggle.click()
      }, 'no-requests')
      await act(async () => {
        await (await browser.elementByCss('a[href="/photo/42"]')).click()
      })
      await retry(async () => {
        expect(
          await browser.elementByCss('[data-go-page="intercepted"]').text()
        ).toContain('intercepted-photo:42')
      }, 30_000)
    },
    coldGoBuildTimeout
  )

  it(
    'redirects, 404s, and sets cookies from the Go page',
    async () => {
      const redirect = await next.fetch('/go?go=redirect', {
        redirect: 'manual',
      })
      expect(redirect.status).toBe(307)
      expect(
        new URL(redirect.headers.get('location')!, next.url).pathname
      ).toBe('/')

      const notFound = await next.fetch('/go?go=notfound')
      expect(notFound.status).toBe(404)
      const notFoundHtml = await notFound.text()
      expect(notFoundHtml).toContain('data-custom-not-found')
      expect(notFoundHtml).toContain('Custom Not Found')
      // The fallback renders inside the TSX root layout (serialized in the
      // Flight payload rather than the initial HTML shell).
      expect(notFoundHtml).toContain('data-tsx-root')

      const cookie = await next.fetch('/go?go=setcookie')
      expect(cookie.status).toBe(200)
      const setCookie = cookie.headers.get('set-cookie') ?? ''
      expect(setCookie).toContain('go_page_set=from-go-page')
      const cookieAttributes = setCookie
        .split(';')
        .map((attribute) => attribute.trim())
      expect(cookieAttributes).toContain('Max-Age=30')
      expect(cookieAttributes).toContain('HttpOnly')
    },
    coldGoBuildTimeout
  )
})
