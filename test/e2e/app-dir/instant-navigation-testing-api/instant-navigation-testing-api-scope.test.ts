import { isNextDev, nextTestSetup } from 'e2e-utils'
import { instant } from '@next/playwright'
import type * as Playwright from 'playwright'
import { join } from 'node:path'
import { setupInstantNavigationTesting } from './instant-navigation-testing-api.util'

const { openPage } = setupInstantNavigationTesting()

describe('instant-navigation-testing-api', () => {
  const { next } = nextTestSetup({
    files: join(__dirname, 'fixtures', 'default'),
  })

  it('throws when attempting to nest instant scopes', async () => {
    const page = await openPage(next, '/')

    await instant(page, async () => {
      // Attempt to acquire the lock again by nesting instant() calls.
      // The inner call detects the cookie is already set and throws
      // before touching the browser state.
      let caughtError: Error | undefined
      try {
        await instant(page, async () => {})
      } catch (e) {
        caughtError = e as Error
      }
      expect(caughtError).toBeDefined()
      expect(caughtError!.message).toContain('already active')
    })
  })

  it('recovers from a stale instant cookie left by a prior scope', async () => {
    const page = await openPage(next, '/')

    // Simulate a cookie leaked by a previous instant() scope. A locked MPA page
    // load re-writes the cookie asynchronously and can resurrect it right after
    // a prior scope's release deletes it, leaving a captured-state entry in the
    // shared browser context. Because the context is reused across tests, a new
    // instant() call must treat that residue as stale (clearing it) rather than
    // reporting an active scope, or every following test would cascade-fail.
    const { hostname } = new URL(next.url)
    await page.context().addCookies([
      {
        name: 'next-instant-navigation-testing',
        value: JSON.stringify([1, 'c-stale', null]),
        domain: hostname,
        path: '/',
      },
    ])

    let ranCallback = false
    await instant(page, async () => {
      ranCallback = true
      await page.click('#link-to-target')
      const loadingShell = page.locator('[data-testid="loading-shell"]')
      await loadingShell.waitFor({ state: 'visible' })
    })
    expect(ranCallback).toBe(true)

    // After exiting the scope the cookie is gone again, so a normal navigation
    // is not locked and dynamic content streams in.
    const dynamicContent = page.locator('[data-testid="dynamic-content"]')
    await dynamicContent.waitFor({ state: 'visible' })
  })

  it('clears a Domain-scoped instant cookie resurrected during unlock and streams dynamic content', async () => {
    const page = await openPage(next, '/')
    const browser = page.context().browser()
    if (!browser) {
      throw new Error('Expected the page context to expose a browser instance')
    }
    const otherContext = await browser.newContext()
    try {
      const otherPage = await otherContext.newPage()
      otherPage.setDefaultTimeout(20_000)

      // Deterministically trigger the late-write resurrection race on a locked
      // MPA load: hold the second `cookieStore.get` (called by
      // `writeCookieValue()` with the real pre-deletion Domain/Path cookie)
      // until the external delete fires the `change` event, flush the held
      // write first so it resurrects the cookie while `lockState` is still
      // held, then forward the `deleted` event to Next.js's listener.
      await otherPage.addInitScript(() => {
        if (typeof cookieStore === 'undefined') {
          return
        }
        const COOKIE_NAME = 'next-instant-navigation-testing'
        const origGet = cookieStore.get.bind(cookieStore)
        const origAddEventListener =
          cookieStore.addEventListener.bind(cookieStore)
        let getCount = 0
        let releaseHeldWrite: (() => void) | null = null

        cookieStore.get = ((...args: Parameters<typeof cookieStore.get>) => {
          const promise = origGet(...args)
          const firstArg = args[0]
          const targetName =
            typeof firstArg === 'string'
              ? firstArg
              : firstArg
                ? firstArg.name
                : undefined
          if (
            targetName === COOKIE_NAME &&
            (self as { __next_instant_test?: unknown }).__next_instant_test
          ) {
            getCount++
            if (getCount === 2) {
              return promise.then(
                (existing) =>
                  new Promise((resolve) => {
                    releaseHeldWrite = () => resolve(existing)
                    ;(
                      window as { __instantWriteHeld?: boolean }
                    ).__instantWriteHeld = true
                  })
              )
            }
          }
          return promise
        }) as typeof cookieStore.get

        cookieStore.addEventListener = ((
          type: string,
          listener: EventListenerOrEventListenerObject | null,
          options?: boolean | AddEventListenerOptions
        ) => {
          if (type === 'change' && typeof listener === 'function') {
            return origAddEventListener(
              type,
              (event: Event) => {
                const deletedList = (event as CookieChangeEvent).deleted
                const deleted =
                  Array.isArray(deletedList) &&
                  deletedList.some((c) => c.name === COOKIE_NAME)
                if (deleted && releaseHeldWrite) {
                  const flush = releaseHeldWrite
                  releaseHeldWrite = null
                  flush()
                  // Yield a macrotask so `writeCookieValue()`'s `.then()`
                  // resurrects the cookie via `document.cookie` before the
                  // deleted-event handler releases the lock and clears it.
                  setTimeout(() => listener(event), 0)
                  return
                }
                listener(event)
              },
              options
            )
          }
          return origAddEventListener(type, listener, options)
        }) as typeof cookieStore.addEventListener
      })

      await instant(
        otherPage,
        async () => {
          await otherPage.goto(next.url + '/target-page')

          const loadingShell = otherPage.locator(
            '[data-testid="loading-shell"]'
          )
          await loadingShell.waitFor({ state: 'visible' })
          expect(
            await otherPage.locator('[data-testid="dynamic-content"]').count()
          ).toBe(0)

          // Wait until `writeCookieValue()`'s `cookieStore.get` has resolved
          // and is parked, ready to resurrect the cookie on unlock.
          await otherPage.waitForFunction(() =>
            Boolean(
              (window as { __instantWriteHeld?: boolean }).__instantWriteHeld
            )
          )
        },
        { baseURL: next.url }
      )

      // After exiting `instant()`, the deleted-cookie handler must expire the
      // resurrected Domain/Path-scoped cookie before refreshing so dynamic
      // content streams in and subsequent reloads are not re-locked.
      const dynamicContent = otherPage.locator(
        '[data-testid="dynamic-content"]'
      )
      await dynamicContent.waitFor({ state: 'visible' })
      expect(await dynamicContent.textContent()).toContain(
        'Dynamic content loaded'
      )

      const remainingCookies = await otherContext.cookies()
      expect(
        remainingCookies.find(
          (c) => c.name === 'next-instant-navigation-testing'
        )
      ).toBeUndefined()

      await otherPage.reload()
      await dynamicContent.waitFor({ state: 'visible' })
      expect(await dynamicContent.textContent()).toContain(
        'Dynamic content loaded'
      )
    } finally {
      await otherContext.close()
    }
  })

  it('allows concurrent instant scopes across separate browser contexts', async () => {
    const page = await openPage(next, '/')

    // A second, independent browser context. Its cookie jar and its page's
    // navigation lock are separate from the first context's, so a concurrent
    // instant() scope here must not be reported as already active against the
    // first. This guards against tracking the active scope per-process instead
    // of per-context.
    const browser = page.context().browser()
    if (!browser) {
      throw new Error('Expected the page context to expose a browser instance')
    }
    const otherContext = await browser.newContext()
    try {
      const otherPage = await otherContext.newPage()
      await otherPage.goto(next.url)

      let ranFirst = false
      let ranSecond = false
      await Promise.all([
        instant(page, async () => {
          ranFirst = true
          await page.click('#link-to-target')
          await page
            .locator('[data-testid="loading-shell"]')
            .waitFor({ state: 'visible' })
        }),
        instant(otherPage, async () => {
          ranSecond = true
          await otherPage.click('#link-to-target')
          await otherPage
            .locator('[data-testid="loading-shell"]')
            .waitFor({ state: 'visible' })
        }),
      ])
      expect(ranFirst).toBe(true)
      expect(ranSecond).toBe(true)
    } finally {
      await otherContext.close()
    }
  })

  it('shows the content of a page after another browser context loaded the same page', async () => {
    const page = await openPage(next, '/')
    const browser = page.context().browser()
    if (!browser) {
      throw new Error('expected a browser instance')
    }
    const otherContext = await browser.newContext()
    const otherPage = await otherContext.newPage()
    try {
      await instant(
        otherPage,
        async () => {
          await instant(page, async () => {
            for (const each of [page, otherPage]) {
              await each.goto(next.url + '/target-page')
              await each
                .locator('[data-testid="loading-shell"]')
                .waitFor({ state: 'visible' })
            }
          })

          await page
            .locator('[data-testid="dynamic-content"]')
            .waitFor({ state: 'visible' })
          expect(
            await otherPage.locator('[data-testid="dynamic-content"]').count()
          ).toBe(0)
        },
        { baseURL: next.url }
      )
    } finally {
      await otherContext.close()
    }
  })

  it('subsequent navigations after instant scope are not locked', async () => {
    const page = await openPage(next, '/')

    // First, do an MPA navigation within an instant scope
    await instant(page, async () => {
      await page.reload()
      const homeTitle = page.locator('[data-testid="home-title"]')
      await homeTitle.waitFor({ state: 'visible' })
    })

    // After exiting the instant scope, navigations work normally again
    // Client-side navigation should load dynamic content
    await page.click('#link-to-target')
    const dynamicContent = page.locator('[data-testid="dynamic-content"]')
    await dynamicContent.waitFor({ state: 'visible' })
    expect(await dynamicContent.textContent()).toContain(
      'Dynamic content loaded'
    )

    // Navigate back to home
    await page.goBack()
    const homeTitle = page.locator('[data-testid="home-title"]')
    await homeTitle.waitFor({ state: 'visible' })

    // Another MPA navigation (reload) should also work normally
    await page.goto(page.url().replace(/\/$/, '') + '/target-page')
    await dynamicContent.waitFor({ state: 'visible' })
    expect(await dynamicContent.textContent()).toContain(
      'Dynamic content loaded'
    )
  })

  it('throws descriptive error on fresh page without baseURL', async () => {
    const page = await openPage(next, '/')
    const freshPage = await page.context().newPage()
    try {
      let caughtError: Error | undefined
      try {
        await instant(freshPage, async () => {})
      } catch (e) {
        caughtError = e as Error
      }
      // Snapshot the error message
      expect(caughtError!.message).toMatchInlineSnapshot(`
        "Could not infer the base URL of the application.

        instant() needs to know the base URL so it can configure the
        browser before the first page load. If the page is already
        loaded, the base URL is detected automatically.
        Otherwise, you can fix this in one of two ways:

        1. Pass a baseURL option:

          await instant(page, async () => {
            await page.goto('http://localhost:3000')
            // ...
          }, { baseURL: 'http://localhost:3000' })

          Tip: If you use baseURL in your Playwright config, you can
          get it from the test fixture:

            test('my test', async ({ page, baseURL }) => {
              await instant(page, async () => {
                // ...
              }, { baseURL })
            })

        2. Navigate to a page before calling instant():

          await page.goto('http://localhost:3000')
          await instant(page, async () => {
            // ...
          })"
      `)

      // Verify the stack trace points at the caller, not at the
      // internals of the instant() helper.
      const firstFrame = caughtError!
        .stack!.split('\n')
        .find((line) => line.trimStart().startsWith('at '))
      expect(firstFrame).not.toContain('resolveURL')
      expect(firstFrame).not.toContain('at instant ')
    } finally {
      await freshPage.close()
    }
  })

  it('sets cookie before first navigation when using baseURL', async () => {
    const page = await openPage(next, '/')
    const freshPage = await page.context().newPage()
    try {
      await instant(
        freshPage,
        async () => {
          // Navigate to a page for the first time within the instant scope.
          // The cookie was set via addCookies before this navigation, so
          // the server sees it on the initial request and blocks dynamic data.
          await freshPage.goto(next.url + '/target-page')

          // The loading shell appears immediately
          const loadingShell = freshPage.locator(
            '[data-testid="loading-shell"]'
          )
          await loadingShell.waitFor({ state: 'visible' })
          expect(await loadingShell.textContent()).toContain(
            'Loading target page...'
          )

          // Dynamic content has not streamed in yet
          const dynamicContent = freshPage.locator(
            '[data-testid="dynamic-content"]'
          )
          expect(await dynamicContent.count()).toBe(0)
        },
        { baseURL: next.url }
      )

      // After exiting the instant scope, dynamic content streams in
      const dynamicContent = freshPage.locator(
        '[data-testid="dynamic-content"]'
      )
      await dynamicContent.waitFor({ state: 'visible' })
      expect(await dynamicContent.textContent()).toContain(
        'Dynamic content loaded'
      )
    } finally {
      await freshPage.close()
    }
  })

  it('clears cookie after instant scope exits', async () => {
    const page = await openPage(next, '/')

    await instant(page, async () => {
      await page.reload()
      const homeTitle = page.locator('[data-testid="home-title"]')
      await homeTitle.waitFor({ state: 'visible' })
    })

    // The instant cookie should be cleaned up
    const cookies = await page.context().cookies()
    const instantCookie = cookies.find(
      (c) => c.name === 'next-instant-navigation-testing'
    )
    expect(instantCookie).toBeUndefined()
  })

  it('blocks out-of-band client fetch during instant scope (SPA)', async () => {
    const page = await openPage(next, '/')

    await instant(page, async () => {
      await page.click('#link-to-client-fetch')

      // The page title appears (it's a client component, rendered immediately)
      const title = page.locator('[data-testid="client-fetch-title"]')
      await title.waitFor({ state: 'visible' })

      // The fetch to /api/data is blocked, so the loading state persists
      const loading = page.locator('[data-testid="fetched-data-loading"]')
      await loading.waitFor({ state: 'visible' })

      // The fetched data has NOT arrived
      const fetchedData = page.locator('[data-testid="fetched-data"]')
      expect(await fetchedData.count()).toBe(0)
    })

    // After exiting the instant scope, the fetch completes
    const fetchedData = page.locator('[data-testid="fetched-data"]')
    await fetchedData.waitFor({ state: 'visible' })
    expect(await fetchedData.textContent()).toContain('api response')
  })

  it('blocks out-of-band client fetch during instant scope (MPA)', async () => {
    const page = await openPage(next, '/')

    await instant(page, async () => {
      await page.click('#plain-link-to-client-fetch')

      // The page title appears
      const title = page.locator('[data-testid="client-fetch-title"]')
      await title.waitFor({ state: 'visible' })

      // The fetch to /api/data is blocked, so the loading state persists
      const loading = page.locator('[data-testid="fetched-data-loading"]')
      await loading.waitFor({ state: 'visible' })

      // The fetched data has NOT arrived
      const fetchedData = page.locator('[data-testid="fetched-data"]')
      expect(await fetchedData.count()).toBe(0)
    })

    // After exiting the instant scope, the fetch completes
    const fetchedData = page.locator('[data-testid="fetched-data"]')
    await fetchedData.waitFor({ state: 'visible' })
    expect(await fetchedData.textContent()).toContain('api response')
  })

  if (isNextDev) {
    it('lets dev-server requests through during instant scope', async () => {
      const page = await openPage(next, '/')

      await instant(page, async () => {
        await page.click('#link-to-client-fetch')

        // The out-of-band fetch to /api/data is blocked by the lock
        const loading = page.locator('[data-testid="fetched-data-loading"]')
        await loading.waitFor({ state: 'visible' })

        // But dev-server requests (hot-reloader middleware endpoints like the
        // error overlay and source maps) bypass the lock and resolve while the
        // scope is still active. Without the bypass this evaluate would hang
        // until the scope ends.
        const status = await page.evaluate(() =>
          fetch('/__nextjs_server_status').then((res) => res.status)
        )
        expect(status).toBe(200)

        // The blocked fetch still hasn't resolved
        const fetchedData = page.locator('[data-testid="fetched-data"]')
        expect(await fetchedData.count()).toBe(0)
      })
    })
  }

  it('clears cookie even when callback throws', async () => {
    const page = await openPage(next, '/')

    await expect(
      instant(page, async () => {
        throw new Error('test error')
      })
    ).rejects.toThrow('test error')

    // The instant cookie should still be cleaned up
    const cookies = await page.context().cookies()
    const instantCookie = cookies.find(
      (c) => c.name === 'next-instant-navigation-testing'
    )
    expect(instantCookie).toBeUndefined()
  })

  // A page that reads a dynamic value (e.g. `await cookies()`) at the root with
  // no Suspense boundary above it produces an empty static shell. Serving that
  // shell under the instant lock would be a blank document with no way to
  // release the lock, so every reload would render the same empty shell and
  // leave the user stuck. The framework breaks that loop: it surfaces the error
  // and clears the instant cookie so the next reload renders the route
  // normally. We assert the user-facing outcome, not transport details (status
  // code, Set-Cookie) which legitimately differ across dev, `next start`, and
  // deploy.
  it('recovers on reload for a blocking route under the instant lock', async () => {
    const browser = await next.browser('/root-blocking-page', {
      beforePageLoad(p: Playwright.Page) {
        const { hostname } = new URL(next.url)
        p.context().addCookies([
          {
            name: 'next-instant-navigation-testing',
            value: '[0]',
            domain: hostname,
            path: '/',
          },
        ])
      },
    })

    // In development the empty shell surfaces as an error overlay so the
    // developer sees why the route is blocking.
    if (isNextDev) {
      await expect(browser).toDisplayRedbox(`
       {
         "description": "This route has no static shell to display while navigations are paused. Next.js has released the pause.

       Reload the page without pausing navigations in the Navigation Inspector. In a Playwright test, open the route outside \`instant()\` from @next/playwright. Check the terminal or browser for details about what blocked the route.

       Learn more: https://nextjs.org/docs/app/guides/instant-navigation#fixing-a-navigation-that-blocks",
         "environmentLabel": null,
         "label": "Runtime Error",
         "source": null,
         "stack": [],
       }
      `)
    }

    // The empty shell can render nothing useful, but the instant cookie is
    // cleared, so reloading renders the route normally instead of the blank
    // shell.
    await browser.refresh()

    const content = await browser
      .elementByCss('[data-testid="root-blocking-content"]')
      .text()
    expect(content).toContain('testCookie:')
  })
})
