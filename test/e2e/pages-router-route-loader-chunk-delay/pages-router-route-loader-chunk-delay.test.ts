import vm from 'node:vm'
import { nextTestSetup } from 'e2e-utils'
import { createPromiseWithResolvers } from 'next/dist/shared/lib/promise-with-resolvers'
import type Router from 'next/dist/shared/lib/router/router'
import { retry } from 'next-test-utils'
import type { Page } from 'playwright'

type PagesRouterWindow = typeof window & {
  next: { router: Router }
  __BUILD_MANIFEST?: Record<string, string[]>
}

// Reproduces vercel/next.js#93758: when a Pages Router route's chunks take
// longer than the route-loader timeout (~3.8s) to load, the route loader
// times out and `pageLoader.loadPage()` rejects -- even though the chunks
// eventually succeed. In Turbopack production builds, registering a page
// starts loading its chunks asynchronously. The route loader must wait for
// that work before starting the entrypoint timeout.
//
// Without the fix the test fails with:
//   Route did not complete loading: /track
//
// Webpack production registers the page entrypoint from the loaded script,
// so `script.onload` already implies registration. Dev mode has its own
// deadline gate (`devBuildPromise`).
// @force-gate turbopack && start
describe('pages-router-route-loader-chunk-delay', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  async function loadTrackWithDelayedAssets(
    pattern: string
  ): Promise<{ ok: boolean; message?: string }> {
    const delayMs = 5000

    let playwrightPage: Page | undefined
    const browser = await next.browser('/', {
      beforePageLoad(page) {
        playwrightPage = page
      },
    })

    await retry(async () => {
      expect(await browser.elementByCss('#home').text()).toBe('home')
    })

    if (!playwrightPage) throw new Error('playwrightPage was not captured')
    await playwrightPage.route(pattern, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, delayMs))
      await route.continue()
    })

    // `router.push` masks this failure by falling back to a hard navigation,
    // so call the underlying page loader directly.
    return browser.eval<any>(async () => {
      try {
        const { router } = (window as PagesRouterWindow).next
        await router.pageLoader.loadPage('/track')
        return { ok: true }
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        }
      }
    })
  }

  it('should not time out when JavaScript chunks load slowly', async () => {
    expect(
      await loadTrackWithDelayedAssets('**/_next/static/**/*.js*')
    ).toEqual({ ok: true })
  })

  it('should wait for a shared JavaScript chunk already loading for another route', async () => {
    const firstRoute = '/shared-a'
    const secondRoute = '/shared-b'
    let playwrightPage: Page | undefined
    await next.browser('/', {
      beforePageLoad(page) {
        playwrightPage = page
      },
    })
    if (!playwrightPage) throw new Error('playwrightPage was not captured')
    const page = playwrightPage

    const manifest = await page.waitForFunction(
      ([first, second]) => {
        const files = (window as PagesRouterWindow).__BUILD_MANIFEST
        const firstScript = files?.[first]?.[0]
        const secondScript = files?.[second]?.[0]
        if (!firstScript || !secondScript) return false
        return {
          firstScript,
          secondScript,
          initialScripts: Array.from(document.scripts, (script) =>
            script.src ? new URL(script.src).pathname : ''
          ),
        }
      },
      [firstRoute, secondRoute]
    )
    const files = await manifest.jsonValue()
    if (!files)
      throw new Error('Expected both page scripts in the build manifest')
    const { firstScript, secondScript, initialScripts } = files

    async function pageChunks(script: string) {
      const response = await next.fetch(`/_next/${script}`)
      expect(response.status).toBe(200)
      const paths = new Set<string>()
      vm.runInNewContext(await response.text(), {
        __turbopack_load_page_chunks__(
          _route: string,
          chunks: (string | { path: string })[]
        ) {
          for (const chunk of chunks) {
            paths.add(
              `/_next/${typeof chunk === 'string' ? chunk : chunk.path}`
            )
          }
        },
      })
      return paths
    }

    const [firstChunks, secondChunks] = await Promise.all([
      pageChunks(firstScript),
      pageChunks(secondScript),
    ])
    const sharedChunk = [...firstChunks].find(
      (path) =>
        path.endsWith('.js') &&
        secondChunks.has(path) &&
        !initialScripts.includes(path)
    )
    if (!sharedChunk) {
      throw new Error(
        'The two routes must share a non-initial JavaScript chunk'
      )
    }

    const releaseChunk = createPromiseWithResolvers<void>()
    const isSharedChunk = (url: URL) => url.pathname === sharedChunk
    await page.route(isSharedChunk, async (route) => {
      await releaseChunk.promise
      await route.continue()
    })

    const loadPage = (route: string) =>
      page.evaluate(async (pathname) => {
        try {
          const { router } = (window as PagesRouterWindow).next
          await router.pageLoader.loadPage(pathname)
          return { ok: true }
        } catch (err) {
          return {
            ok: false,
            message: err instanceof Error ? err.message : String(err),
          }
        }
      }, route)

    try {
      const sharedRequest = page.waitForRequest((request) =>
        isSharedChunk(new URL(request.url()))
      )
      const firstLoad = loadPage(firstRoute)
      await sharedRequest

      const secondStub = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === `/_next/${secondScript}`
      )
      const secondLoad = loadPage(secondRoute)
      await secondStub
      // Keep the shared request pending beyond the 3.8s route timeout,
      // after the second page has started loading its chunks.
      await new Promise((resolve) => setTimeout(resolve, 5000))
      releaseChunk.resolve()
      expect(await Promise.all([firstLoad, secondLoad])).toEqual([
        { ok: true },
        { ok: true },
      ])
    } finally {
      releaseChunk.resolve()
      await page.unroute(isSharedChunk)
    }
  })

  it('should time out when CSS chunks load slowly', async () => {
    expect(
      await loadTrackWithDelayedAssets('**/_next/static/**/*.css*')
    ).toEqual({
      ok: false,
      message: 'Route did not complete loading: /track',
    })
  })
})
