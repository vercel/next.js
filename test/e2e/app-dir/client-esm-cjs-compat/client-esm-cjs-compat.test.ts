import fs from 'fs-extra'
import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import {
  findAllTelemetryEvents,
  listClientChunks,
  retry,
} from 'next-test-utils'

describe('client-esm-cjs-compat', () => {
  const { next, isTurbopack, isNextDev, isNextStart } = nextTestSetup({
    files: __dirname,
    dependencies: {
      'legacy-cjs-consumer': 'file:./legacy-cjs-consumer',
      'my-next': 'file:./my-next',
    },
    env: {
      NEXT_TELEMETRY_DEBUG: '1',
    },
  })

  it('supports legacy CJS require() of Next.js client APIs in App Router', async () => {
    const errors: string[] = []
    const browser = await next.browser('/', {
      beforePageLoad(page) {
        page.on('pageerror', (err) => errors.push(err.message))
      },
    })

    await retry(async () => {
      expect(await browser.elementByCss('#cjs-app-dynamic').text()).toBe(
        'dynamic-ok'
      )
      expect(await browser.elementByCss('#cjs-app-process-emit').text()).toBe(
        'true'
      )
    })
    expect(
      await browser.elementByCss('#cjs-app-process-emit-guarded').text()
    ).toBe('function')
    expect(await browser.elementByCss('#my-next-widget').text()).toBe(
      'my-next-cjs-widget'
    )
    expect(await browser.elementByCss('#cjs-app-compat').text()).toBe('null')
    expect(await browser.elementByCss('#cjs-app-link-status').text()).toBe(
      'idle'
    )
    expect(
      await browser.elementByCss('#cjs-app-image').getAttribute('alt')
    ).toBe('pixel')

    const types = JSON.parse(
      await browser.elementByCss('#cjs-app-types').text()
    )
    expect(types).toEqual({
      linkIsFn: true,
      linkIsOwnDefault: true,
      useLinkStatusIsFn: true,
      headIsFn: true,
      scriptIsFn: true,
      scriptModIsFn: isTurbopack ? true : expect.any(Boolean),
      dynamicIsFn: true,
      dynamicModIsFn: isTurbopack ? true : expect.any(Boolean),
      errorDefaultSame: true,
      errorCatchErrorIsFn: true,
    })

    await browser.elementByCss('#server-action-btn').click()
    await retry(async () => {
      expect(await browser.elementByCss('#server-action-result').text()).toBe(
        'pong:esm'
      )
    })

    if (isNextDev && isTurbopack) {
      const distDir = path.join(next.testDir, next.distDir)
      const staticBundleBasenames = (await listClientChunks(distDir)).filter(
        (p) => p.endsWith('.js')
      )
      let staticBundles = ''
      for (const basename of staticBundleBasenames) {
        staticBundles += await fs.readFile(path.join(distDir, basename), 'utf8')
      }
      expect(staticBundles).toContain(
        'next/dist/esm/client/sequential-call-server.js'
      )
      expect(staticBundles).toContain(
        'next/dist/esm/client/app-find-source-map-url.js'
      )
      expect(staticBundles).not.toContain(
        'next/dist/build/webpack/loaders/next-flight-loader/action-client-wrapper.js'
      )
      expect(staticBundles).not.toContain('next/dist/client/app-call-server.js')
      expect(staticBundles).not.toContain(
        'next/dist/client/app-find-source-map-url.js'
      )
    }

    await browser.eval('window.__spaNavSentinel = "app-alive"')
    await browser.elementByCss('#cjs-app-link').click()
    await retry(async () => {
      expect(await browser.elementByCss('#app-about-heading').text()).toBe(
        'App About Page'
      )
    })
    expect(await browser.eval('window.__spaNavSentinel')).toBe('app-alive')

    expect(errors).toEqual([])
  })

  it('supports legacy CJS require() of next/router and next/link in Pages Router without splitting singletons', async () => {
    const errors: string[] = []
    const browser = await next.browser('/pages-home', {
      beforePageLoad(page) {
        page.on('pageerror', (err) => errors.push(err.message))
      },
    })

    await retry(async () => {
      expect(await browser.elementByCss('#cjs-pages-dynamic').text()).toBe(
        'pages-dynamic-ok'
      )
      expect(await browser.elementByCss('#cjs-pages-singleton').text()).toBe(
        'true'
      )
    })
    expect(await browser.elementByCss('#cjs-pages-events-load').text()).toBe(
      'true'
    )
    expect(await browser.elementByCss('#cjs-pages-use-router').text()).toBe(
      '/pages-home'
    )
    expect(await browser.elementByCss('#cjs-pages-with-router').text()).toBe(
      '/pages-home'
    )
    expect(
      await browser.elementByCss('#cjs-pages-with-router-deep').text()
    ).toBe('true')
    if (isTurbopack) {
      expect(
        await browser.elementByCss('#cjs-pages-with-router-deep-direct').text()
      ).toBe('true')
    }
    expect(await browser.elementByCss('#cjs-pages-compat').text()).toBe(
      '/pages-home'
    )
    expect(
      await browser.elementByCss('#cjs-pages-image').getAttribute('alt')
    ).toBe('pixel')

    // Test imperative Router.push via CJS require('next/router') and verify true SPA navigation
    await browser.eval('window.__spaNavSentinel = "pages-alive"')
    await browser.elementByCss('#cjs-pages-push-btn').click()
    await retry(async () => {
      expect(await browser.elementByCss('#pages-about-heading').text()).toBe(
        'Pages About Page'
      )
    })
    expect(await browser.eval('window.__spaNavSentinel')).toBe('pages-alive')
    expect(await browser.eval('window.__pagesRouteEvents')).toContain(
      '/pages-about'
    )

    // Navigate back and verify CJS <Link> click is also a client-side SPA transition
    await browser.back()
    await retry(async () => {
      expect(await browser.elementByCss('#cjs-pages-link').text()).toBe(
        'Pages Link About'
      )
    })
    expect(await browser.eval('window.__spaNavSentinel')).toBe('pages-alive')
    await browser.elementByCss('#cjs-pages-link').click()
    await retry(async () => {
      expect(await browser.elementByCss('#pages-about-heading').text()).toBe(
        'Pages About Page'
      )
    })
    expect(await browser.eval('window.__spaNavSentinel')).toBe('pages-alive')

    expect(errors).toEqual([])
  })

  // `NEXT_TELEMETRY_DEBUG` build-log events are only printed by local `next build`.
  if (isNextStart && isTurbopack) {
    it('attributes browser-only CommonJS next/script usage through the cjs-compat bridge', async () => {
      const featureUsageEvents = findAllTelemetryEvents(
        next.cliOutput,
        'NEXT_BUILD_FEATURE_USAGE'
      )

      expect(featureUsageEvents).toContainEqual({
        featureName: 'next/script',
        invocationCount: 3,
      })
    })
  }
})
