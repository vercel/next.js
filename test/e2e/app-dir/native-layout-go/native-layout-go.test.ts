import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// Native root `layout.go` (v1) renders the document shell through the Go
// worker outside React's streaming machinery, so it is incompatible with
// the Cache Components static shell (PPR) in v1. It is also rejected in
// adapter builds (the Rust layout endpoint emits a build error there), and
// Vercel deployments build through the adapter path, hence `!deploy`.
// @force-gate turbopack && !cacheComponents && !deploy
describe('native-layout-go', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: {
      // Node's route-table watcher also needs polling in this fixture.
      WATCHPACK_POLLING: '50',
      TURBO_ENGINE_IGNORE_DIRTY: '1',
      TURBO_ENGINE_SNAPSHOT_IDLE_TIMEOUT_MILLIS: '1000',
      TURBO_ENGINE_SNAPSHOT_MIN_ACTIVE_TIME_MILLIS: '0',
    },
  })
  // A first native request waits for a cold Go build of the toolchain helper, the standard
  // library and the layout. CI runs this suite three times concurrently with an empty Go build
  // cache, where that request has taken up to 168s, beyond the default 120s test timeout.
  const coldGoBuildTimeout = 180_000

  async function createBrowser(pathname: string) {
    return next.browser(pathname, { pushErrorAsConsoleLog: true })
  }

  it(
    'serves the Go root layout shell around the TS page and echoes header and cookie',
    async () => {
      const response = await next.fetch('/', {
        headers: {
          'x-go-layout': 'hello',
          cookie: 'go_layout_cookie=from-cookie',
        },
      })
      expect(response.status).toBe(200)
      const html = await response.text()
      expect(html).toContain('<html')
      expect(html).toContain('data-go-layout')
      expect(html).toContain('go-header:hello')
      expect(html).toContain('go-cookie:from-cookie')
      expect(html).toContain('TS Page')
    },
    coldGoBuildTimeout
  )

  it(
    'hydrates without mismatch errors and the counter increments on click',
    async () => {
      // Compile the Go layout first, so the browser load below does not wait
      // on a cold Go build.
      await next.fetch('/')

      const browser = await createBrowser('/')
      await retry(async () => {
        expect(await browser.elementByCss('h1').text()).toBe('TS Page')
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
      // Production React reports hydration mismatches as minified errors
      // (#418 text, #423/#425 hydration), which do not contain "hydrat".
      // Dev mismatch warnings mention hydration failing / content not
      // matching; production reports minified React errors #418/#423/#425.
      // (Benign devtools lines like "Next.js page already hydrated" and
      // "Next.js hydrate callback fired" must not trip this.)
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
    'redirects when the Go layout calls Redirect for ?go=redirect',
    async () => {
      const response = await next.fetch('/?go=redirect', {
        redirect: 'manual',
      })
      expect(response.status).toBe(307)
      expect(response.headers.get('location')).toContain('/redirect-target')
    },
    coldGoBuildTimeout
  )

  it(
    'responds 404 when the Go layout calls NotFound for ?go=notfound',
    async () => {
      const response = await next.fetch('/?go=notfound')
      expect(response.status).toBe(404)
    },
    coldGoBuildTimeout
  )

  it(
    'wraps nested TSX layouts and renders the modal parallel slot from Go',
    async () => {
      const nested = await next.fetch('/nested')
      expect(nested.status).toBe(200)
      const nestedHtml = await nested.text()
      expect(nestedHtml).toContain('data-go-layout')
      expect(nestedHtml).toContain('data-tsx-layout="nested"')
      expect(nestedHtml).toContain('Nested TS Page')

      const home = await next.fetch('/')
      const homeHtml = await home.text()
      expect(homeHtml).toContain('data-go-slot="modal"')
      expect(homeHtml).toContain('Modal Slot Content')
    },
    coldGoBuildTimeout
  )

  it(
    'propagates Set-Cookie from the Go layout to the response',
    async () => {
      const response = await next.fetch('/?go=setcookie')
      expect(response.status).toBe(200)
      const setCookie = response.headers.get('set-cookie') ?? ''
      expect(setCookie).toContain('go_set=from-go')
      expect(setCookie).toContain('Max-Age=60')
      expect(setCookie).toContain('HttpOnly')
      expect(await response.text()).toContain('TS Page')
    },
    coldGoBuildTimeout
  )

  it(
    'hoists TSX page metadata into the Go-rendered head',
    async () => {
      const response = await next.fetch('/')
      const html = await response.text()
      expect(html).toContain('name="description"')
      expect(html).toContain('from-tsx-page')
    },
    coldGoBuildTimeout
  )
})
