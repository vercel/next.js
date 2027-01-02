import { nextTestSetup } from 'e2e-utils'
import { instant } from '@next/playwright'
import { join } from 'node:path'
import { setupInstantNavigationTesting } from './instant-navigation-testing-api.util'

const { openPage } = setupInstantNavigationTesting()

describe('instant-navigation-testing-api', () => {
  const { next } = nextTestSetup({
    files: join(__dirname, 'fixtures', 'default'),
  })

  // Cookies are session data carried by the app shell, so on a client
  // navigation they ARE available in the instant shell — unless a param is read
  // before the cookie, which makes the app-shell render suspend at the
  // (withheld) param before it reaches the cookie. On a full page load the
  // document render defers the cookie regardless.
  describe('cookies in the instant shell', () => {
    // Skipped: `/cookies-page` is a non-partial route (it opts into neither
    // `partialPrefetching` nor a per-route `prefetch`/`instant` config), so its
    // speculative static prefetch is fuller than the app-shell render and
    // supersedes it in the segment cache if it's applied last. The cookie that
    // only the app shell carries is dropped before it reaches the instant
    // shell, and #95150's shell handling only engages under partial
    // prefetching, so it does not cover this case.
    //
    // If we later detect that a route reads cookies during app-shell
    // generation, we should opt it into either partial prefetching, so that
    // only the app shell is fetched on the client, or runtime prefetching, so
    // that a speculative prefetch can never regress the content an app shell
    // initially showed, and cookie-dependent content is not removed once a
    // speculative prefetch (for a link whose instant app shell we already
    // displayed) has settled.
    it.skip('includes app-shell cookie values in the instant shell during client navigation', async () => {
      const page = await openPage(next, '/', {
        cookies: [{ name: 'testCookie', value: 'hello' }],
      })

      await instant(page, async () => {
        await page.click('#link-to-cookies-page')

        const title = page.locator('[data-testid="cookies-page-title"]')
        await title.waitFor({ state: 'visible' })

        // Cookies are session data in the app shell, and nothing gates them,
        // so the value should be available inside the instant scope.
        const cookieValue = page.locator('[data-testid="cookie-value"]')
        // Expected-failing today (see the note above): the cookie never reaches
        // the shell, so cap the wait rather than spend the default 60s on a
        // known timeout. A real fix puts the cookie in the same captured shell
        // as the title above, so it surfaces well within this.
        await cookieValue.waitFor({ state: 'visible', timeout: 3000 })
        expect(await cookieValue.textContent()).toContain('testCookie: hello')
      })
    })

    it('excludes a cookie read after a param access from the instant shell during client navigation', async () => {
      const page = await openPage(next, '/', {
        cookies: [{ name: 'testCookie', value: 'hello' }],
      })

      await instant(page, async () => {
        await page.click('#link-to-cookies-with-param')

        const title = page.locator('[data-testid="cookies-param-title"]')
        await title.waitFor({ state: 'visible' })

        // The component awaits `params` before `cookies()`. The app shell
        // withholds params, so it suspends before the cookie read — the cookie
        // value is NOT in the instant shell; its Suspense fallback is shown.
        const fallback = page.locator('[data-testid="cookies-param-fallback"]')
        await fallback.waitFor({ state: 'visible' })
        expect(
          await page.locator('[data-testid="cookies-param-value"]').count()
        ).toBe(0)
      })

      // After exiting the instant scope, the cookie value streams in.
      const cookieValue = page.locator('[data-testid="cookies-param-value"]')
      await cookieValue.waitFor({ state: 'visible' })
      expect(await cookieValue.textContent()).toContain('testCookie: hello')
    })

    it('does not include cookie values in instant shell during page load', async () => {
      const page = await openPage(next, '/', {
        cookies: [{ name: 'testCookie', value: 'hello' }],
      })

      await instant(page, async () => {
        await page.click('#plain-link-to-cookies-page')

        const title = page.locator('[data-testid="cookies-page-title"]')
        await title.waitFor({ state: 'visible' })

        const fallback = page.locator('[data-testid="cookies-fallback"]')
        await fallback.waitFor({ state: 'visible' })

        const cookieValue = page.locator('[data-testid="cookie-value"]')
        expect(await cookieValue.count()).toBe(0)
      })

      // After exiting instant scope, cookie value streams in
      const cookieValue = page.locator('[data-testid="cookie-value"]')
      await cookieValue.waitFor({ state: 'visible', timeout: 10000 })
      expect(await cookieValue.textContent()).toContain('testCookie: hello')
    })
  })

  // Verifies that search params are excluded from the instant navigation shell.
  // The shell should only contain static content — these runtime values should
  // be blocked behind a Suspense boundary until the instant lock is released.
  // (Cookies are session data carried by the app shell, and dynamic route
  // params without `generateStaticParams` are covered separately below.)
  //
  // The route reads the search param inside a <Suspense> boundary without
  // opting into `instant: { prefetch: 'runtime' }`. During the instant scope,
  // the static page title should be visible and the Suspense fallback should be
  // shown, but the resolved value should NOT be present.
  describe('search params are excluded from instant shell', () => {
    it('does not include search param values in instant shell during client navigation', async () => {
      const page = await openPage(next, '/')

      await instant(page, async () => {
        await page.click('#link-to-search-params')

        // Static page title is visible
        const title = page.locator('[data-testid="search-params-title"]')
        await title.waitFor({ state: 'visible' })

        // Suspense fallback is visible
        const fallback = page.locator('[data-testid="search-params-fallback"]')
        await fallback.waitFor({ state: 'visible' })

        // Search param content is NOT in the shell
        const searchParamContent = page.locator(
          '[data-testid="search-param-content"]'
        )
        expect(await searchParamContent.count()).toBe(0)
      })

      // After exiting instant scope, search param content streams in
      const searchParamContent = page.locator(
        '[data-testid="search-param-content"]'
      )
      await searchParamContent.waitFor({ state: 'visible' })
      expect(await searchParamContent.textContent()).toContain('foo: bar')
    })

    it('does not include search param values in instant shell during page load', async () => {
      const page = await openPage(next, '/')

      await instant(page, async () => {
        await page.click('#plain-link-to-search-params')

        // Static page title is visible
        const title = page.locator('[data-testid="search-params-title"]')
        await title.waitFor({ state: 'visible' })

        // Suspense fallback is visible
        const fallback = page.locator('[data-testid="search-params-fallback"]')
        await fallback.waitFor({ state: 'visible' })

        // Search param content is NOT in the shell
        const searchParamContent = page.locator(
          '[data-testid="search-param-content"]'
        )
        expect(await searchParamContent.count()).toBe(0)
      })

      // After exiting instant scope, search param content streams in
      const searchParamContent = page.locator(
        '[data-testid="search-param-content"]'
      )
      await searchParamContent.waitFor({ state: 'visible', timeout: 10000 })
      expect(await searchParamContent.textContent()).toContain('foo: bar')
    })
  })

  describe('statically generated params are included in instant shell', () => {
    it('includes statically generated param values in instant shell during client navigation', async () => {
      const page = await openPage(next, '/')

      await instant(page, async () => {
        await page.click('#link-to-static-params')

        // Static page title is visible
        const title = page.locator('[data-testid="static-params-title"]')
        await title.waitFor({ state: 'visible' })

        // Param value IS in the shell (slug 'hello' is in generateStaticParams)
        const paramValue = page.locator('[data-testid="static-param-value"]')
        await paramValue.waitFor({ state: 'visible' })
        expect(await paramValue.textContent()).toContain('slug: hello')

        // Suspense fallback is NOT visible
        const fallback = page.locator('[data-testid="static-params-fallback"]')
        expect(await fallback.count()).toBe(0)
      })
    })

    it('includes statically generated param values in instant shell during page load', async () => {
      const page = await openPage(next, '/')

      await instant(page, async () => {
        await page.click('#plain-link-to-static-params')

        // Static page title is visible
        const title = page.locator('[data-testid="static-params-title"]')
        await title.waitFor({ state: 'visible' })

        // Param value IS in the shell (slug 'hello' is in generateStaticParams)
        const paramValue = page.locator('[data-testid="static-param-value"]')
        await paramValue.waitFor({ state: 'visible' })
        expect(await paramValue.textContent()).toContain('slug: hello')

        // Suspense fallback is NOT visible
        const fallback = page.locator('[data-testid="static-params-fallback"]')
        expect(await fallback.count()).toBe(0)
      })
    })
  })

  // A route with no `generateStaticParams` is never fallback-upgradeable, so a
  // concrete param render is never cached back into the static prefetch shell.
  // The param read therefore stays a dynamic write behind the Suspense boundary
  // and is gated by the instant lock — it must never appear in the instant
  // shell, regardless of how the navigation is triggered. (A route that does
  // define `generateStaticParams` is exercised above; there a non-listed param
  // legitimately upgrades to static after its first render, so it is not a
  // reliable runtime value to assert exclusion on.)
  describe('dynamic route params without generateStaticParams are excluded from instant shell', () => {
    it('during client navigation', async () => {
      const page = await openPage(next, '/')

      await instant(page, async () => {
        await page.click('#link-to-ungenerated-params')

        // Suspense fallback is visible in the instant shell
        const fallback = page.locator(
          '[data-testid="ungenerated-params-fallback"]'
        )
        await fallback.waitFor({ state: 'visible' })

        // The resolved param value must not be present in the shell
        const paramValue = page.locator(
          '[data-testid="ungenerated-param-value"]'
        )
        expect(await paramValue.count()).toBe(0)
      })

      // After the instant scope exits, the param value streams in normally
      const paramValue = page.locator('[data-testid="ungenerated-param-value"]')
      await paramValue.waitFor({ state: 'visible' })
      expect(await paramValue.textContent()).toContain('slug: anything')
    })

    it('during page load', async () => {
      const page = await openPage(next, '/')

      await instant(page, async () => {
        await page.click('#plain-link-to-ungenerated-params')

        // Static page title is visible
        const title = page.locator('[data-testid="ungenerated-params-title"]')
        await title.waitFor({ state: 'visible' })

        // Suspense fallback is visible
        const fallback = page.locator(
          '[data-testid="ungenerated-params-fallback"]'
        )
        await fallback.waitFor({ state: 'visible' })

        // The resolved param value must not be present in the shell
        const paramValue = page.locator(
          '[data-testid="ungenerated-param-value"]'
        )
        expect(await paramValue.count()).toBe(0)
      })

      // After exiting instant scope, the param value streams in
      const paramValue = page.locator('[data-testid="ungenerated-param-value"]')
      await paramValue.waitFor({ state: 'visible', timeout: 10000 })
      expect(await paramValue.textContent()).toContain('slug: anything')
    })

    // In development each document gets its debug data by request ID. Two
    // documents that shared one render of the shell would share that ID, and
    // one of them would never finish loading. Production has no debug data.
    // @force-gate dev
    it('finishes loading two documents that load the same fallback shell at the same time', async () => {
      const page = await openPage(next, '/')
      const browser = page.context().browser()
      if (!browser) {
        throw new Error('expected a browser instance')
      }
      const otherContext = await browser.newContext()
      try {
        const otherPage = await otherContext.newPage()
        otherPage.setDefaultTimeout(20_000)
        const documents = [
          { page, slug: 'a' },
          { page: otherPage, slug: 'b' },
        ]

        await instant(
          otherPage,
          () =>
            instant(page, async () => {
              await Promise.all(
                documents.map(async (doc) => {
                  await doc.page.goto(`${next.url}/story/${doc.slug}`)
                  await doc.page
                    .locator('[data-testid="story-fallback"]')
                    .waitFor({ state: 'visible' })
                  expect(
                    await doc.page
                      .locator('[data-testid="story-content"]')
                      .count()
                  ).toBe(0)
                })
              )

              const [id, otherId] = await Promise.all(
                documents.map((doc) =>
                  doc.page.evaluate(() => Reflect.get(self, '__next_r'))
                )
              )
              expect(typeof id).toBe('string')
              expect(typeof otherId).toBe('string')
              expect(id).not.toBe(otherId)

              // Releasing before hydration falls back to a hard reload, which
              // would hide a document that cannot finish.
              await Promise.all(
                documents.map((doc) =>
                  doc.page.waitForFunction(
                    () => Reflect.get(window, '__NEXT_HYDRATED') === true
                  )
                )
              )
            }),
          { baseURL: next.url }
        )

        await Promise.all(
          documents.map(async (doc) => {
            const content = doc.page.locator('[data-testid="story-content"]')
            await content.waitFor({ state: 'visible' })
            expect(await content.textContent()).toBe(`story: ${doc.slug}`)
          })
        )
      } finally {
        await otherContext.close()
      }
    })

    // A hover/intent prefetch must not cache resolved runtime data that then
    // leaks into the shell once the instant lock is acquired.
    it('does not leak runtime data from a hover prefetch', async () => {
      const page = await openPage(next, '/')

      // Hover over the link to trigger an intent prefetch, then wait for it.
      await page.hover('#link-to-ungenerated-params')
      await page.waitForTimeout(3000)

      await instant(page, async () => {
        await page.click('#link-to-ungenerated-params')

        // Static page title is visible
        const title = page.locator('[data-testid="ungenerated-params-title"]')
        await title.waitFor({ state: 'visible' })

        // Suspense fallback is visible
        const fallback = page.locator(
          '[data-testid="ungenerated-params-fallback"]'
        )
        await fallback.waitFor({ state: 'visible' })

        // Param value is NOT in the shell, even though a hover prefetch ran
        // before the instant lock was acquired
        const paramValue = page.locator(
          '[data-testid="ungenerated-param-value"]'
        )
        expect(await paramValue.count()).toBe(0)
      })

      // After exiting instant scope, the param value streams in
      const paramValue = page.locator('[data-testid="ungenerated-param-value"]')
      await paramValue.waitFor({ state: 'visible' })
      expect(await paramValue.textContent()).toContain('slug: anything')
    })
  })

  it('does include dynamic route params in the instant shell when runtime prefetching is enabled', async () => {
    const page = await openPage(next, '/')

    await instant(page, async () => {
      await page.click('#link-to-ungenerated-params-runtime')

      // The param value IS in the shell because the route opts into runtime
      // prefetching, so the prefetch resolves `slug` rather than returning
      // the generic fallback.
      const paramValue = page.locator(
        '[data-testid="ungenerated-param-runtime-value"]'
      )
      await paramValue.waitFor({ state: 'visible' })
      expect(await paramValue.textContent()).toContain('slug: anything')

      // Suspense fallback is NOT visible
      const fallback = page.locator(
        '[data-testid="ungenerated-params-runtime-fallback"]'
      )
      expect(await fallback.count()).toBe(0)
    })
  })

  // Two routes mix a `generateStaticParams`-covered param (`lang`) with an
  // uncovered one (`slug`); they differ in prefetch capability, which is what
  // each test exercises.
  //
  // `mixed-params` does NOT opt into runtime prefetching, so a normal (no
  // `prefetch` prop) navigation carries only the covered `lang` in the static
  // shell. Inside the instant scope `lang` is shown while the uncovered `slug`
  // and the request-time `connection()` sibling both stay deferred behind their
  // Suspense fallbacks. Because the route can never runtime-prefetch, `slug` is
  // deferred here.
  it('shows only the static param in the instant shell on a normal navigation to a mixed route', async () => {
    const page = await openPage(next, '/')

    await instant(page, async () => {
      await page.click('#link-to-mixed-params')

      // The covered `lang` comes from the static shell.
      const lang = page.locator('[data-testid="mixed-lang"]')
      await lang.waitFor({ state: 'visible' })
      expect(await lang.textContent()).toContain('lang: en')

      // The uncovered `slug` is a fallback param and there is no runtime
      // prefetch, so it stays on its Suspense fallback and its value is absent.
      await page
        .locator('[data-testid="mixed-slug-fallback"]')
        .waitFor({ state: 'visible' })
      expect(
        await page.locator('[data-testid="mixed-slug-value"]').count()
      ).toBe(0)

      // The request-time `connection()` sibling likewise stays on its fallback
      // and must not leak into the instant scope.
      await page
        .locator('[data-testid="mixed-dynamic-fallback"]')
        .waitFor({ state: 'visible' })
      expect(
        await page.locator('[data-testid="mixed-dynamic-value"]').count()
      ).toBe(0)
    })

    // After the lock releases, the uncovered `slug` and the request-time
    // content stream in.
    const slug = page.locator('[data-testid="mixed-slug-value"]')
    await slug.waitFor({ state: 'visible' })
    expect(await slug.textContent()).toContain('slug: anything')
    await page
      .locator('[data-testid="mixed-dynamic-value"]')
      .waitFor({ state: 'visible' })
  })

  // With `prefetch` on the link, the runtime prefetch ('2') resolves ALL
  // params, so inside the instant scope both `lang` (static shell) and `slug`
  // (runtime prefetch) are shown, while the genuinely request-time
  // `connection()` sibling stays deferred until the lock releases.
  it('resolves the covered param from the static shell and the uncovered param from the runtime prefetch in a mixed route', async () => {
    const page = await openPage(next, '/')

    await instant(page, async () => {
      await page.click('#link-to-mixed-params-runtime')

      // The generateStaticParams-covered `lang` comes from the static shell.
      const lang = page.locator('[data-testid="mixed-lang"]')
      await lang.waitFor({ state: 'visible' })
      expect(await lang.textContent()).toContain('lang: en')

      // The uncovered `slug` is resolved by the runtime prefetch and surfaces
      // inside the instant scope.
      const slug = page.locator('[data-testid="mixed-slug-value"]')
      await slug.waitFor({ state: 'visible' })
      expect(await slug.textContent()).toContain('slug: anything')

      // The request-time dynamic sibling stays on its fallback under the lock.
      await page
        .locator('[data-testid="mixed-dynamic-fallback"]')
        .waitFor({ state: 'visible' })
      expect(
        await page.locator('[data-testid="mixed-dynamic-value"]').count()
      ).toBe(0)
    })

    // After the lock releases, the request-time content streams in while both
    // params remain visible.
    await page
      .locator('[data-testid="mixed-dynamic-value"]')
      .waitFor({ state: 'visible' })
    expect(
      await page.locator('[data-testid="mixed-lang"]').textContent()
    ).toContain('lang: en')
    expect(
      await page.locator('[data-testid="mixed-slug-value"]').textContent()
    ).toContain('slug: anything')
  })
})
