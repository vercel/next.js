import vm from 'vm'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('pages-turbopack-build-manifest', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  // The shared runtime bootstrap is only emitted in production. Development
  // also needs a different policy for hot reloading.
  // @force-gate prod
  it('hydrates a static page when CSP blocks inline scripts', async () => {
    const path = '/?csp=1'
    const response = await next.fetch(path)
    expect(response.headers.get('content-security-policy')).toBe(
      "script-src 'self'"
    )

    const browser = await next.browser(path)
    await browser.elementById('show-link-b').click()
    await browser.waitForElementByCss('#to-b')
  })

  // Webpack's client build manifest lists every chunk of every route, and the
  // per-route chunk lists only get deduplicated in Turbopack production builds.
  // @force-gate turbopack && prod
  it('should only map each route to its page loader in _buildManifest.js', async () => {
    const $ = await next.render$('/')
    const src = $('script[src*="/_buildManifest.js"]').attr('src')
    expect(src).toBeDefined()
    const res = await next.fetch(src!)
    expect({ src, status: res.status }).toEqual({ src, status: 200 })
    const source = await res.text()

    // The per-route chunk lists live in each route's page loader chunk, which
    // is only fetched on navigation or prefetch. The manifest is loaded on
    // every page, so it must not repeat them.
    expect(source).not.toContain('__TURBOPACK_PAGE_BOOTSTRAP')
    expect(source).not.toContain('.css')

    const sandbox: { self: Record<string, any> } = { self: {} }
    vm.runInNewContext(source, sandbox)
    const manifest = sandbox.self.__BUILD_MANIFEST
    const routes = Object.keys(manifest).filter(
      (key) => !key.startsWith('__') && key !== 'sortedPages'
    )
    expect(routes).toEqual(expect.arrayContaining(['/', '/a', '/b']))
    for (const route of routes) {
      expect({ route, files: manifest[route] }).toEqual({
        route,
        files: [expect.stringMatching(/\.js$/)],
      })
    }
  })

  it('should apply CSS before rendering a page after client-side navigation', async () => {
    const browser = await next.browser('/')
    await browser.eval('window.__marker = true')

    await browser.elementByCss('#push-a').click()
    await browser.waitForElementByCss('#a')

    // The navigation was client-side.
    expect(await browser.eval('window.__marker')).toBe(true)
    // The page's own and its shared component's stylesheets had loaded by the
    // time the page first rendered.
    expect(await browser.eval('window.__styles.a')).toEqual({
      a: 'rgb(255, 0, 0)',
      'a-shared': 'rgb(0, 0, 255)',
    })
    await retry(async () => {
      expect(await browser.elementByCss('#a-ready').text()).toBe('ready')
      expect(await browser.elementByCss('#dynamic').text()).toBe('dynamic')
    })
  })

  // @force-gate prefetching
  it('should prefetch and then navigate to a route', async () => {
    const loadedPaths = new Set<string>()
    const browser = await next.browser('/', {
      beforePageLoad(page) {
        page.on('response', (response) => {
          if (response.ok()) loadedPaths.add(new URL(response.url()).pathname)
        })
      },
    })
    await browser.eval('window.__marker = true')

    let scripts: string[] = []
    await retry(async () => {
      const files: string[] = await browser.eval(
        `window.__BUILD_MANIFEST['/b']`
      )
      scripts = files
        .filter((file) => file.endsWith('.js'))
        .map((file) => `/_next/${file}`)
      expect(scripts).not.toBeEmpty()
    })
    const missingScripts = () =>
      scripts.filter((script) => !loadedPaths.has(script))
    // Nothing has loaded the route yet.
    expect(missingScripts()).not.toBeEmpty()

    // The link prefetches `/b` once it's in the viewport.
    await browser.elementByCss('#show-link-b').click()
    await retry(async () => {
      expect(missingScripts()).toEqual([])
    })

    await browser.elementByCss('#to-b').click()
    await browser.waitForElementByCss('#b')

    expect(await browser.eval('window.__marker')).toBe(true)
    expect(await browser.eval('window.__styles.b')).toEqual({
      b: 'rgb(0, 128, 0)',
      'b-shared': 'rgb(0, 0, 255)',
    })
    await retry(async () => {
      expect(await browser.elementByCss('#b-ready').text()).toBe('ready')
    })
  })
})
