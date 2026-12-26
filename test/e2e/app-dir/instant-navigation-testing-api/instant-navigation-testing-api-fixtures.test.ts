import { isNextDev, nextTestSetup } from 'e2e-utils'
import { instant } from '@next/playwright'
import { join } from 'node:path'
import { setupInstantNavigationTesting } from './instant-navigation-testing-api.util'

const { openPage } = setupInstantNavigationTesting()

;(process.env.__NEXT_CACHE_COMPONENTS === 'true' ? describe.skip : describe)(
  'instant-navigation-testing-api - without Cache Components',
  () => {
    const { next } = nextTestSetup({
      files: join(__dirname, 'fixtures', 'no-cache-components'),
    })

    it('does not enable instant navigation', async () => {
      const page = await openPage(next, '/target')

      const dynamicContent = page.locator('[data-testid="dynamic-content"]')
      await dynamicContent.waitFor({ state: 'visible' })

      await instant(page, async () => {
        const response = await page.reload()
        expect(response?.status()).toBe(200)
        const cookie = await response?.request().headerValue('cookie')
        expect(cookie?.includes('next-instant-navigation-testing=')).toBe(true)

        // Normal streaming can also show loading.tsx at the load event. Only a
        // locked reload bootstraps hydration from the static shell.
        const isInstant = await page.evaluate(() => !!self.__next_instant_test)
        expect(isInstant).toBe(false)
        await dynamicContent.waitFor({ state: 'visible' })
      })
    })
  }
)

describe('instant-navigation-testing-api - root params', () => {
  const { next } = nextTestSetup({
    files: join(__dirname, 'fixtures', 'root-params'),
  })

  it('includes root param in instant shell', async () => {
    const page = await openPage(next, '/en')

    const langValue = page.locator('[data-testid="lang-value"]')
    await langValue.waitFor({ state: 'visible' })
    expect(await langValue.textContent()).toContain('lang: en')

    await instant(page, async () => {
      await page.reload()

      // The root param value is still visible (it's statically known)
      await langValue.waitFor({ state: 'visible' })
      expect(await langValue.textContent()).toContain('lang: en')
    })
  })
})

describe('instant-navigation-testing-api - partial prefetching (App Shells)', () => {
  const { next } = nextTestSetup({
    files: join(__dirname, 'fixtures', 'partial-prefetch'),
    // Skew protection (deployment-id asset versioning) is orthogonal to the
    // shell-restriction behavior under test. Disable it so the suite exercises
    // only the navigation-lock behavior.
    disableAutoSkewProtection: true,
  })

  // Under Partial Prefetching with App Shells, an auto (partial) prefetch only
  // warms the shell — the concrete-param entry is not speculatively
  // prefetched. The testing lock simulates that warm cache: a navigation may
  // only match the shell entry, never an entry that varies on concrete route
  // params, even if such an entry happens to be warm in the cache (here, from a
  // sibling prefetch={true} link). Without the restriction, the navigation
  // would match the warm `slug: hello` entry and show it instantly.
  it('restricts navigation to the shell even when a concrete-param entry is warm', async () => {
    const page = await openPage(next, '/')

    // Warm both entries for /dynamic-params/hello:
    //  - the prefetch={true} sibling link does a speculative (whole-route)
    //    prefetch, warming the concrete slug=hello segment entry, and
    //  - the default link does a partial prefetch, warming the shell entry
    //    (params -> Fallback) that the restricted navigation should render.
    await page.hover('#full-link')
    await page.hover('#partial-link')
    await page.waitForTimeout(3000)

    await instant(page, async () => {
      // Navigate via the default (partial) link. Even though the concrete
      // slug=hello entry is warm, the lock restricts the read to the shell.
      await page.click('#partial-link')

      // A shell boundary is shown — either the route-level loading.tsx or the
      // page's inner Suspense fallback — proving the navigation rendered the
      // shell rather than the warm concrete entry.
      const shell = page.locator(
        '[data-testid="route-loading"], [data-testid="params-fallback"]'
      )
      await shell.first().waitFor({ state: 'visible' })

      // The concrete param value is NOT matched.
      const paramValue = page.locator('[data-testid="param-value"]')
      expect(await paramValue.count()).toBe(0)
    })

    // After the instant scope exits, the concrete value streams in normally.
    const paramValue = page.locator('[data-testid="param-value"]')
    await paramValue.waitFor({ state: 'visible' })
    expect(await paramValue.textContent()).toContain('slug: hello')
  })

  // A prefetch={true} link triggers a speculative (whole-route) prefetch, so
  // the concrete-param entry IS prefetched. In that case the lock must NOT
  // restrict to the shell — the navigation is allowed to match the concrete
  // entry, since that's what a warm cache would actually contain.
  it('allows matching concrete params when the link uses prefetch={true}', async () => {
    const page = await openPage(next, '/')

    await instant(page, async () => {
      await page.click('#full-link')

      // The concrete param value is matched and shown instantly.
      const paramValue = page.locator('[data-testid="param-value"]')
      await paramValue.waitFor({ state: 'visible' })
      expect(await paramValue.textContent()).toContain('slug: hello')

      // The Suspense fallback (shell) is NOT shown.
      const fallback = page.locator('[data-testid="params-fallback"]')
      expect(await fallback.count()).toBe(0)
    })
  })

  it('does not hang when a runtime prefetch aborts on sync IO during PrefetchRuntime', async () => {
    const page = await openPage(next, '/')

    await instant(page, async () => {
      await page.click('#sync-io-prefetch-runtime-link')

      const title = page.locator(
        '[data-testid="sync-io-prefetch-runtime-title"]'
      )
      await title.waitFor({ state: 'visible' })
      expect(await title.textContent()).toContain('Sync IO Prefetch Runtime')
      expect(new URL(page.url()).pathname).toBe(
        '/sync-io-prefetch-runtime/hello'
      )

      // Runtime content rendered before the sync IO abort is still written into
      // the cache and shown immediately.
      const runtimeMarker = page.locator('[data-testid="runtime-marker"]')
      await runtimeMarker.waitFor({ state: 'visible' })
      expect(await runtimeMarker.textContent()).toContain('runtime ready')

      // The component that hit Date.now() after awaiting params was aborted
      // during the runtime prefetch, so its Suspense fallback is shown until
      // the live navigation completes.
      const fallback = page.locator(
        '[data-testid="sync-io-prefetch-runtime-fallback"]'
      )
      await fallback.waitFor({ state: 'visible' })
      expect(
        await page
          .locator('[data-testid="sync-io-prefetch-runtime-value"]')
          .count()
      ).toBe(0)
    })

    // After exiting the instant scope, the dynamic value streams in normally.
    const value = page.locator('[data-testid="sync-io-prefetch-runtime-value"]')
    await value.waitFor({ state: 'visible' })
    expect(await value.textContent()).toMatch(/slug: hello, timestamp: \d+/)
  })

  it('does not hang when a runtime prefetch aborts on sync IO during ShellRuntime', async () => {
    const page = await openPage(next, '/')

    await instant(page, async () => {
      await page.click('#sync-io-shell-runtime-link')

      const title = page.locator('[data-testid="sync-io-shell-runtime-title"]')
      await title.waitFor({ state: 'visible' })
      expect(await title.textContent()).toContain('Sync IO Shell Runtime')
      expect(new URL(page.url()).pathname).toBe('/sync-io-shell-runtime')

      const fallback = page.locator(
        '[data-testid="sync-io-shell-runtime-fallback"]'
      )
      await fallback.waitFor({ state: 'visible' })
      expect(
        await page
          .locator('[data-testid="sync-io-shell-runtime-value"]')
          .count()
      ).toBe(0)
    })

    const value = page.locator('[data-testid="sync-io-shell-runtime-value"]')
    await value.waitFor({ state: 'visible' })
    expect(await value.textContent()).toMatch(/timestamp: \d+/)
  })
})

// A route with no static shell — `cookies()` read outside any <Suspense>, no
// `instant = false` — is a hard `next build` error (it can't be prerendered),
// so it can't live in a fixture that gets production-built. The Instant
// Navigation behavior it exercises (the destination must not commit under the
// lock) is a dev-time concern, so this suite uses a dedicated fixture and runs
// in dev only; `next start`/deploy register a single placeholder so the build
// is never attempted.
describe('instant-navigation-testing-api - blocking routes (dev only)', () => {
  if (!isNextDev) {
    it('skips blocking route tests outside dev (route cannot be production-built)', () => {})
    return
  }

  const { next } = nextTestSetup({
    files: join(__dirname, 'fixtures', 'blocking'),
  })

  // The cookie value must not commit while the instant lock is held; it only
  // streams in after the lock releases.
  it('does not include blocking cookies read outside a Suspense in the instant shell', async () => {
    const page = await openPage(next, '/', {
      cookies: [{ name: 'testCookie', value: 'hello' }],
    })
    await page
      .locator('[data-testid="home-title"]')
      .waitFor({ state: 'visible' })

    await instant(page, async () => {
      await page.click('#link-to-blocking-cookies')

      const cookieValue = page.locator('[data-testid="blocking-cookie-value"]')
      // Poll past the point where a leak previously committed (~10s), breaking
      // early so a regression fails fast.
      for (let i = 0; i < 8; i++) {
        await page.waitForTimeout(1000)
        if (await cookieValue.count()) break
      }
      expect(await cookieValue.count()).toBe(0)
    })

    // After exiting the instant scope, the cookie value streams in.
    const cookieValue = page.locator('[data-testid="blocking-cookie-value"]')
    await cookieValue.waitFor({ state: 'visible' })
    expect(await cookieValue.textContent()).toContain('testCookie: hello')
  })
})
