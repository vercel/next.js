/**
 * Tests for the Instant Navigation Testing API.
 *
 * The `instant` helper allows tests to assert on the prefetched UI state
 * before dynamic data streams in. This enables deterministic testing of
 * loading states without race conditions.
 *
 * Usage example:
 *
 *   await instant(page, async () => {
 *     await page.click('a[href="/products/123"]')
 *     // Assert on the prefetched loading UI
 *     await expect(page.locator('[data-testid="loading-shell"]')).toBeVisible()
 *     // Dynamic content hasn't streamed in yet
 *     expect(await page.locator('[data-testid="price"]').count()).toBe(0)
 *   })
 *   // After exiting instant(), dynamic content streams in
 *   await expect(page.locator('[data-testid="price"]')).toBeVisible()
 *
 * NOTE: This API is not exposed in production builds by default. These tests
 * use the experimental.exposeTestingApiInProductionBuild flag to enable the
 * API in production mode for testing purposes.
 */

import { nextTestSetup } from 'e2e-utils'
import { instant } from '@next/playwright'
import { join } from 'node:path'
import { setupInstantNavigationTesting } from './instant-navigation-testing-api.util'

const { openPage, navigationRequests } = setupInstantNavigationTesting()

describe('instant-navigation-testing-api', () => {
  const { next } = nextTestSetup({
    files: join(__dirname, 'fixtures', 'default'),
  })

  it('renders prefetched loading shell instantly during navigation', async () => {
    const page = await openPage(next, '/')

    await instant(page, async () => {
      await page.click('#link-to-target')

      // The loading shell appears immediately, without waiting for dynamic data
      const loadingShell = page.locator('[data-testid="loading-shell"]')
      await loadingShell.waitFor({ state: 'visible' })
      expect(await loadingShell.textContent()).toContain(
        'Loading target page...'
      )

      // Dynamic content has not streamed in yet
      const dynamicContent = page.locator('[data-testid="dynamic-content"]')
      expect(await dynamicContent.count()).toBe(0)
    })

    // After exiting the instant scope, dynamic content streams in. Releasing
    // the lock must resolve client-side rather than hard reloading the
    // document.
    const navigationsAtUnlock = navigationRequests.length
    const dynamicContent = page.locator('[data-testid="dynamic-content"]')
    await dynamicContent.waitFor({ state: 'visible' })
    expect(await dynamicContent.textContent()).toContain(
      'Dynamic content loaded'
    )
    expect(navigationRequests.length).toBe(navigationsAtUnlock)
  })

  it('renders runtime-prefetched content instantly during navigation', async () => {
    const page = await openPage(next, '/')

    await instant(page, async () => {
      await page.click('#link-to-runtime-prefetch')

      // Content that depends on search params appears immediately because
      // it was included in the runtime prefetch
      const searchParamValue = page.locator(
        '[data-testid="search-param-value"]'
      )
      await searchParamValue.waitFor({ state: 'visible' })
      expect(await searchParamValue.textContent()).toContain(
        'myParam: testValue'
      )

      // The loading state for dynamic content is visible
      const innerLoading = page.locator('[data-testid="inner-loading"]')
      await innerLoading.waitFor({ state: 'visible' })
      expect(await innerLoading.textContent()).toContain(
        'Loading dynamic content...'
      )

      // Dynamic content has not streamed in yet
      const dynamicContent = page.locator('[data-testid="dynamic-content"]')
      expect(await dynamicContent.count()).toBe(0)
    })

    // After exiting the instant scope, dynamic content streams in
    const dynamicContent = page.locator('[data-testid="dynamic-content"]')
    await dynamicContent.waitFor({ state: 'visible' })
    expect(await dynamicContent.textContent()).toContain(
      'Dynamic content loaded'
    )

    // Search param content remains visible
    const searchParamValue = page.locator('[data-testid="search-param-value"]')
    expect(await searchParamValue.textContent()).toContain('myParam: testValue')
  })

  // Navigate deeper under the lock. Loading `/blocking-fallback/en` commits the
  // parent layout (which owns the only <Suspense> boundary) and the landing
  // page. `/blocking-fallback/en/s1` is a fallback route (`[scope]` has no
  // generateStaticParams) whose deeper page awaits the uncovered `scope` param
  // and reads `cookies()`. Awaiting the withheld param is what keeps the
  // segment out of the app shell (the app shell is allowed to read cookies, so
  // a cookie read alone would not park it). Navigating into it must stay
  // parked: the committed parent and landing page stay on screen, the deeper
  // page (its title and its cookie value) must not commit while the lock is
  // held, and they stream in only after release.
  it('keeps the committed layout and defers a deeper blocking segment under instant()', async () => {
    const page = await openPage(next, '/blocking-fallback/en', {
      cookies: [{ name: 'testCookie', value: 'hello' }],
    })
    await page
      .locator('[data-testid="blocking-landing"]')
      .waitFor({ state: 'visible' })

    await instant(page, async () => {
      await page.click('#to-blocking-scope')

      const secret = page.locator('[data-testid="blocking-secret"]')
      // Poll past the point where the navigation previously committed,
      // breaking early if the destination leaks so a regression fails fast.
      for (let i = 0; i < 8; i++) {
        await page.waitForTimeout(1000)
        if (await secret.count()) break
      }

      // The parent layout's Suspense already resolved on the landing page, so
      // navigating deeper does NOT re-show its fallback; React keeps the
      // previous page on screen until the blocking destination resolves. So
      // under the lock the committed parent and landing page stay put, and the
      // deeper blocking page (and its cookie read) must not commit.
      expect(
        await page.locator('[data-testid="blocking-parent"]').count()
      ).toBe(1)
      expect(
        await page.locator('[data-testid="blocking-landing"]').count()
      ).toBe(1)
      expect(
        await page.locator('[data-testid="blocking-scope-title"]').count()
      ).toBe(0)
      expect(await secret.count()).toBe(0)
    })

    // After the lock releases, the deeper page and cookie value stream in.
    const secret = page.locator('[data-testid="blocking-secret"]')
    await secret.waitFor({ state: 'visible' })
    expect(await secret.textContent()).toContain('testCookie: hello')
  })

  it('renders full prefetch content instantly when prefetch={true}', async () => {
    const page = await openPage(next, '/')

    await instant(page, async () => {
      await page.click('#link-to-full-prefetch')

      // With prefetch={true}, the dynamic content is included in the prefetch
      // response, so it appears immediately without a loading state
      const content = page.locator('[data-testid="full-prefetch-content"]')
      await content.waitFor({ state: 'visible' })
      expect(await content.textContent()).toContain(
        'Full prefetch content loaded'
      )
    })
  })

  it('renders shell on page reload', async () => {
    const page = await openPage(next, '/target-page')

    // Wait for the page to fully load with dynamic content
    const dynamicContent = page.locator('[data-testid="dynamic-content"]')
    await dynamicContent.waitFor({ state: 'visible' })

    await instant(page, async () => {
      // Reload the page while in instant mode
      await page.reload()

      // The loading shell appears, but dynamic content is blocked
      const loadingShell = page.locator('[data-testid="loading-shell"]')
      await loadingShell.waitFor({ state: 'visible' })
      expect(await loadingShell.textContent()).toContain(
        'Loading target page...'
      )

      // Dynamic content has not streamed in yet
      expect(await dynamicContent.count()).toBe(0)

      // Wait for the instant-mode hydration to finish before releasing the
      // lock. This mirrors real usage, where the cookie is cleared (e.g. via
      // DevTools) after the page is interactive, so the unlock resolves
      // client-side. Releasing before hydration completes intentionally falls
      // back to a hard reload (see refreshOnInstantNavigationUnlock).
      await page.waitForFunction(
        // TODO(as-any): pre-existing cast, not yet reviewed
        // eslint-disable-next-line @next/internal/no-as-any
        () => (globalThis as any).__NEXT_HYDRATED === true
      )
    })

    // After exiting the instant scope, dynamic content streams in. Releasing
    // the lock must resolve client-side rather than hard reloading the
    // document.
    const navigationsAtUnlock = navigationRequests.length
    await dynamicContent.waitFor({ state: 'visible' })
    expect(await dynamicContent.textContent()).toContain(
      'Dynamic content loaded'
    )
    expect(navigationRequests.length).toBe(navigationsAtUnlock)
  })

  it('renders shell on MPA navigation via plain anchor', async () => {
    const page = await openPage(next, '/')

    await instant(page, async () => {
      // Navigate using a plain anchor (triggers full page load)
      await page.click('#plain-link-to-target')

      // The loading shell appears, but dynamic content is blocked
      const loadingShell = page.locator('[data-testid="loading-shell"]')
      await loadingShell.waitFor({ state: 'visible' })
      expect(await loadingShell.textContent()).toContain(
        'Loading target page...'
      )

      // Dynamic content has not streamed in yet
      const dynamicContent = page.locator('[data-testid="dynamic-content"]')
      expect(await dynamicContent.count()).toBe(0)
    })

    // After exiting the instant scope, dynamic content streams in
    const dynamicContent = page.locator('[data-testid="dynamic-content"]')
    await dynamicContent.waitFor({ state: 'visible', timeout: 10000 })
    expect(await dynamicContent.textContent()).toContain(
      'Dynamic content loaded'
    )
  })

  it('reload followed by MPA navigation, both block dynamic data', async () => {
    const page = await openPage(next, '/')

    await instant(page, async () => {
      // Reload the page while in instant mode
      await page.reload()

      // Home page should be visible (static content)
      const homeTitle = page.locator('[data-testid="home-title"]')
      await homeTitle.waitFor({ state: 'visible' })

      // Navigate via plain anchor (MPA navigation)
      await page.click('#plain-link-to-target')

      // The loading shell appears, but dynamic content is blocked
      const loadingShell = page.locator('[data-testid="loading-shell"]')
      await loadingShell.waitFor({ state: 'visible' })

      // Dynamic content has not streamed in yet
      const dynamicContent = page.locator('[data-testid="dynamic-content"]')
      expect(await dynamicContent.count()).toBe(0)
    })

    // After exiting the instant scope, dynamic content streams in
    const dynamicContent = page.locator('[data-testid="dynamic-content"]')
    await dynamicContent.waitFor({ state: 'visible' })
    expect(await dynamicContent.textContent()).toContain(
      'Dynamic content loaded'
    )
  })

  it('successive MPA navigations within instant scope', async () => {
    const page = await openPage(next, '/')

    await instant(page, async () => {
      // First MPA navigation: reload
      await page.reload()
      const homeTitle = page.locator('[data-testid="home-title"]')
      await homeTitle.waitFor({ state: 'visible' })

      // Second MPA navigation: go to target page
      await page.click('#plain-link-to-target')

      // Static shell is visible
      const loadingShell = page.locator('[data-testid="loading-shell"]')
      await loadingShell.waitFor({ state: 'visible' })

      // Dynamic content is blocked
      const dynamicContent = page.locator('[data-testid="dynamic-content"]')
      expect(await dynamicContent.count()).toBe(0)

      // Third MPA navigation: go back to home
      await page.goBack()
      await homeTitle.waitFor({ state: 'visible' })

      // Fourth MPA navigation: go to target page again
      await page.click('#plain-link-to-target')

      // Still shows shell, dynamic content still blocked
      await loadingShell.waitFor({ state: 'visible' })
      expect(await dynamicContent.count()).toBe(0)
    })

    // After exiting instant scope, dynamic content streams in
    const dynamicContent = page.locator('[data-testid="dynamic-content"]')
    await dynamicContent.waitFor({ state: 'visible' })
    expect(await dynamicContent.textContent()).toContain(
      'Dynamic content loaded'
    )
  })

  it('runs a Server Action inside instant() and locks the navigation it starts', async () => {
    const page = await openPage(next, '/server-action-page')
    await page
      .locator('[data-testid="server-action-title"]')
      .waitFor({ state: 'visible' })

    await instant(page, async () => {
      const actionResponse = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          response.request().headers()['next-action'] !== undefined
      )
      await page.click('#submit-action')

      // The action request must reach the Server Action and receive a Flight
      // response, not the page's static HTML shell.
      const response = await actionResponse
      expect((await response.request().allHeaders())['cookie']).toContain(
        'next-instant-navigation-testing='
      )
      expect(response.headers()['content-type']).toContain('text/x-component')

      // The form only navigates after it receives the action's result, so
      // seeing the target's loading shell proves the action completed. That
      // navigation is still held by the lock: only the prefetched loading
      // shell is shown.
      const loadingShell = page.locator('[data-testid="loading-shell"]')
      await loadingShell.waitFor({ state: 'visible' })
      const dynamicContent = page.locator('[data-testid="dynamic-content"]')
      expect(await dynamicContent.count()).toBe(0)
    })

    // After exiting the instant scope, the navigation completes.
    const dynamicContent = page.locator('[data-testid="dynamic-content"]')
    await dynamicContent.waitFor({ state: 'visible' })
    expect(await dynamicContent.textContent()).toContain(
      'Dynamic content loaded'
    )
    expect(new URL(page.url()).pathname).toBe('/target-page')
  })

  it('fully renders the page a Server Action redirects to inside instant()', async () => {
    const page = await openPage(next, '/server-action-page')
    await page
      .locator('[data-testid="server-action-title"]')
      .waitFor({ state: 'visible' })

    const redirectTargetContent = page.locator(
      '[data-testid="redirect-target-content"]'
    )

    // Read the action response while it passes through the test, before the
    // browser receives it. The browser discards the body of a response once
    // the redirect navigates away, so reading it from the page afterwards is
    // not reliable.
    const actionResponse = new Promise<{
      requestCookie: string | undefined
      headers: Record<string, string>
      body: string
    }>((resolve, reject) => {
      page
        .route('**/server-action-page', async (route) => {
          const request = route.request()
          if (
            request.method() !== 'POST' ||
            request.headers()['next-action'] === undefined
          ) {
            return route.fallback()
          }
          try {
            const response = await route.fetch()
            const body = await response.text()
            resolve({
              requestCookie: (await request.allHeaders())['cookie'],
              headers: response.headers(),
              body,
            })
            await route.fulfill({ response, body })
          } catch (error) {
            reject(error)
          }
        })
        .catch(reject)
    })

    await instant(page, async () => {
      await page.click('#submit-redirect-action')

      const response = await actionResponse
      expect(response.requestCookie).toContain(
        'next-instant-navigation-testing='
      )
      expect(response.headers['x-action-redirect']).toContain(
        '/server-action-page/redirect-target'
      )
      expect(response.headers['content-type']).toContain('text/x-component')

      // The action handler renders the redirect target with a server-side
      // request that forwards the action request's cookies, the instant
      // testing cookie included. That inner request must not be treated as a
      // test render: the action response holds the fully rendered page, with
      // the content that reads the cookie, not only its static shell.
      expect(response.body).toContain(
        'Redirect target content (instant cookie: forwarded)'
      )

      // The client navigates with the page from the action response instead
      // of fetching it again, so the redirect target is shown in full while
      // the lock is still held, not stuck on its fallback.
      await page
        .locator('[data-testid="redirect-target-title"]')
        .waitFor({ state: 'visible' })
      await redirectTargetContent.waitFor({ state: 'visible' })
      expect(await redirectTargetContent.textContent()).toBe(
        'Redirect target content (instant cookie: forwarded)'
      )
      expect(
        await page.locator('[data-testid="redirect-target-fallback"]').count()
      ).toBe(0)
      expect(new URL(page.url()).pathname).toBe(
        '/server-action-page/redirect-target'
      )
    })

    // Releasing the lock keeps the page as it is, without a hard reload.
    await redirectTargetContent.waitFor({ state: 'visible' })
    expect(
      await page.locator('[data-testid="redirect-target-fallback"]').count()
    ).toBe(0)
    expect(navigationRequests).toEqual(['/server-action-page'])
    expect(new URL(page.url()).pathname).toBe(
      '/server-action-page/redirect-target'
    )
  })
})
