import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import path from 'path'

// This fixture uses `dynamic` route segment config and an edge-runtime page,
// both incompatible with Cache Components. Skip the suite build there.
// @force-gate !cacheComponents
describe('app dir - next/dynamic', () => {
  const { next, isNextStart, isNextDev } = nextTestSetup({
    files: __dirname,
  })

  it('should handle ssr: false in pages when appDir is enabled', async () => {
    const $ = await next.render$('/legacy/no-ssr')
    expect($.html()).not.toContain('navigator')

    const browser = await next.browser('/legacy/no-ssr')
    expect(await browser.waitForElementByCss('#pure-client').text()).toContain(
      'navigator'
    )
  })

  it('should handle next/dynamic in SSR correctly', async () => {
    const $ = await next.render$('/dynamic')
    // filter out the script
    const selector = 'body div'
    const serverContent = $(selector).text()
    // should load chunks generated via async import correctly with React.lazy
    expect(serverContent).toContain('next-dynamic lazy')
    // should support `dynamic` in both server and client components
    expect(serverContent).toContain('next-dynamic dynamic on server')
    expect(serverContent).toContain('next-dynamic dynamic on client')
    expect(serverContent).toContain('next-dynamic server import client')
    expect(serverContent).not.toContain('next-dynamic dynamic no ssr on client')
  })

  it('should handle next/dynamic in hydration correctly', async () => {
    const browser = await next.browser('/dynamic')
    await browser.waitForElementByCss('#css-text-dynamic-no-ssr-client')

    expect(
      await browser.elementByCss('#css-text-dynamic-no-ssr-client').text()
    ).toBe('next-dynamic dynamic no ssr on client:suffix')
  })

  it('should generate correct client manifest for dynamic chunks', async () => {
    const $ = await next.render$('/chunk-loading/server')
    expect($('h1').text()).toBe('hello')
  })

  it.each(['/dynamic/async-import', '/legacy/async-import'])(
    'should only reference emitted chunks when the next/dynamic component has an async import on %s',
    async (pathname) => {
      const $ = await next.render$(pathname)
      expect($('#async-import-target').text()).toBe(
        'next-dynamic async import target'
      )

      const chunks = new Set(
        $('link[rel="preload"][as="script"], script[src]')
          .toArray()
          .map((el) => el.attribs.href ?? el.attribs.src)
      )
      for (const chunk of chunks) {
        const { status } = await next.fetch(chunk)
        expect({ chunk, status }).toEqual({ chunk, status: 200 })
      }
    }
  )

  it('should render loading by default if loading is specified and loader is slow', async () => {
    const $ = await next.render$('/default-loading')

    // First render in dev should show loading, production build will resolve the content.
    expect($('body').text()).toContain(
      isNextDev ? 'Loading...' : 'This is a dynamically imported component'
    )
  })

  it('should not render loading by default', async () => {
    const $ = await next.render$('/default')
    expect($('#dynamic-component').text()).not.toContain('loading')
  })

  it('should ignore next/dynamic in routes', async () => {
    const response = await next.fetch('/api')
    expect(await response.text()).toEqual('Hello function')
  })

  it('should ignore next/dynamic in sitemap', async () => {
    const response = await next.fetch('/sitemap.xml')
    expect(await response.text()).toInclude('<changefreq>yearly</changefreq>')
  })

  it('should inherit force-static when a child explicitly sets dynamic to auto', async () => {
    const explicitRoute = '/dynamic-auto/force-static/explicit'
    const omittedRoute = '/dynamic-auto/force-static/omitted'
    const renderOptions = {
      headers: { cookie: 'dynamic-auto=should-be-ignored' },
    }

    const explicit = await next.render$(explicitRoute, {}, renderOptions)
    const omitted = await next.render$(omittedRoute, {}, renderOptions)

    expect(explicit('#cookie').text()).toBe('none')
    expect(omitted('#cookie').text()).toBe('none')

    if (isNextStart) {
      const manifest = await next.readJSON('.next/prerender-manifest.json')
      expect(manifest.routes[explicitRoute]).toBeDefined()
      expect(manifest.routes[omittedRoute]).toBeDefined()
      expect(manifest.routes[explicitRoute].initialRevalidateSeconds).toBe(
        manifest.routes[omittedRoute].initialRevalidateSeconds
      )

      const first = await next.render$(explicitRoute)
      const second = await next.render$(explicitRoute)
      expect(first('#now').text()).toBe(second('#now').text())
    }
  })

  it('should treat page-level dynamic auto the same as omitting it', async () => {
    const explicitRoute = '/dynamic-auto/page-level/explicit'
    const omittedRoute = '/dynamic-auto/page-level/omitted'

    const explicit = await next.render$(explicitRoute)
    const omitted = await next.render$(omittedRoute)

    expect(explicit('#now').text()).toBeTruthy()
    expect(omitted('#now').text()).toBeTruthy()

    if (isNextStart) {
      const manifest = await next.readJSON('.next/prerender-manifest.json')
      expect(manifest.routes[explicitRoute]).toBeDefined()
      expect(manifest.routes[omittedRoute]).toBeDefined()
      expect(manifest.routes[explicitRoute].initialRevalidateSeconds).toBe(
        manifest.routes[omittedRoute].initialRevalidateSeconds
      )

      const first = await next.render$(explicitRoute)
      const second = await next.render$(explicitRoute)
      expect(first('#now').text()).toBe(second('#now').text())
    }
  })

  if (isNextDev) {
    it('should directly raise error when dynamic component error on server', async () => {
      const pagePath = 'app/default-loading/dynamic-component.js'
      const page = await next.readFile(pagePath)
      await next.patchFile(
        pagePath,
        page.replace('const isDevTest = false', 'const isDevTest = true')
      )
      await retry(async () => {
        const { status } = await next.fetch('/default-loading')
        expect(status).toBe(200)
      })
    })
  }

  describe('no SSR', () => {
    it('should not render client component imported through ssr: false in client components in edge runtime', async () => {
      // noSSR should not show up in html
      const $ = await next.render$('/dynamic-mixed-ssr-false/client-edge')
      expect($('#server-false-client-module')).not.toContain(
        'ssr-false-client-module-text'
      )
      // noSSR should not show up in browser
      const browser = await next.browser('/dynamic-mixed-ssr-false/client-edge')
      expect(
        await browser.elementByCss('#ssr-false-client-module').text()
      ).toBe('ssr-false-client-module-text')

      // in the server bundle should not contain client component imported through ssr: false
      if (isNextStart) {
        const middlewareManifest = JSON.parse(
          await next.readFile('.next/server/middleware-manifest.json')
        )

        const uniquePageFiles = [
          ...new Set<string>(
            middlewareManifest.functions[
              '/dynamic-mixed-ssr-false/client-edge/page'
            ].files
          ),
        ]

        for (const file of uniquePageFiles) {
          const contents = await next.readFile(path.join('.next', file))
          expect(contents).not.toContain('ssr-false-client-module-text')
        }
      }
    })

    it('should not render client component imported through ssr: false in client components', async () => {
      // noSSR should not show up in html
      const $ = await next.render$('/dynamic-mixed-ssr-false/client')
      expect($('#client-false-client-module')).not.toContain(
        'ssr-false-client-module-text'
      )
      // noSSR should not show up in browser
      const browser = await next.browser('/dynamic-mixed-ssr-false/client')
      expect(
        await browser.elementByCss('#ssr-false-client-module').text()
      ).toBe('ssr-false-client-module-text')

      // in the server bundle should not contain both server and client component imported through ssr: false
      if (isNextStart) {
        const pageServerChunk = await next.readFile(
          '.next/server/app/dynamic-mixed-ssr-false/client/page.js'
        )
        expect(pageServerChunk).not.toContain('ssr-false-client-module-text')
      }
    })

    it('should support dynamic import with accessing named exports from client component', async () => {
      const $ = await next.render$('/dynamic/named-export')
      expect($('#client-button').text()).toBe('this is a client button')
    })

    it('should support dynamic import with TLA in client components', async () => {
      const $ = await next.render$('/dynamic/async-client')
      expect($('#client-button').text()).toBe(
        'this is an async client button with SSR'
      )
      expect($('#client-button-no-ssr').text()).toBe('')

      const browser = await next.browser('/dynamic/async-client')
      expect(await browser.elementByCss('#client-button').text()).toBe(
        'this is an async client button with SSR'
      )
      expect(await browser.elementByCss('#client-button-no-ssr').text()).toBe(
        'this is an async client button'
      )
    })
  })
})
