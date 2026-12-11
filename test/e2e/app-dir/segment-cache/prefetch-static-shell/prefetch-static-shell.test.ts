import { isNextDeploy, nextTestSetup } from 'e2e-utils'
import type * as Playwright from 'playwright'
import { createRouterAct } from 'router-act'
import { testPrefetchStaticShellRequests } from '../prefetch-static-shell-requests-test-utils'
import {
  testPrefetchStaticShellCacheEligibility,
  testPrefetchStaticShellEnsureStatic,
} from '../prefetch-static-shell-cache-eligibility-test-utils'
import { retry } from '../../../../lib/next-test-utils'

const REPRODUCE_UNNECESSARY_RUNTIME_PREFETCH =
  !!process.env.REPRODUCE_UNNECESSARY_RUNTIME_PREFETCH || false

// This suite tests the static App Shell prefetch attempt.
//
// When a route's tree prefetch response carries the static-prefetch hint —
// set iff the render that produced the tree accessed NO runtime data
// (cookies, headers, searchParams, fallback params) — the client's Shell
// prefetch phase attempts STATIC per-segment prefetches of the App Shell
// instead of the runtime shell request it would otherwise issue. Each static
// response signals whether a runtime request would return more than it did,
// and when the responses arrive the scheduler checks that signal for each
// shell segment:
//
// - If every shell segment is sufficient, the Shell phase completes with no
//   runtime request. A segment can be sufficient even when it's partial, as
//   long as its holes are *dynamic* (only fillable by the navigation-time
//   dynamic request, e.g. `connection()`), not *runtime* (fillable by a
//   runtime prefetch, e.g. cookies).
// - If any shell segment is insufficient, the existing single batched
//   runtime shell prefetch fires as a fallback. The attempt is serial,
//   never raced: static attempt → observe → runtime only if needed.
//
// If the hint is unset, the client goes straight to the runtime shell
// request (previous behavior).
//
// All of the above concerns the NEW part of the target tree — the segments
// that differ from the current page. Segments shared with the current page
// are outside the shell-attempt machinery entirely: the shared part of the
// tree always performs the ordinary static per-segment prefetch, in every
// phase, regardless of the hint — mirroring how runtime requests also cover
// only the new part. In this suite the shared part is always just the root
// layout (every link is prefetched from the home page), and its cache entry
// is already populated from the initial page load's seed data, so the shared
// walk is a cache hit and no request fires for it. What the tests can pin is
// the other half of the model: runtime requests never cover the shared part
// (see the layout rejection in the cookies test).
//
// The hint reflects the WHOLE render that produced the tree: any runtime-
// data access unsets it, no matter how late in the render the access
// happened. The per-segment signal is finer-grained: the shell variant of a
// segment response covers only what rendered during the shell stage, so an
// access recorded after that stage leaves the shell variant clean ("no
// runtime request needed for the shell") even though the full response
// records it.
//
// This suite asserts directly on App Shell prefetch responses, so every
// `createRouterAct` call passes `{ includeAppShellRequests: true }` — by
// default router-act excludes runtime shell requests from assertions.
// Expectations additionally use `kind: 'static' | 'runtime'` to assert HOW a
// piece of content arrived: 'static' matches per-segment static prefetch
// requests (including the route tree prefetch), 'runtime' matches dynamic
// prefetch requests (e.g. the runtime shell request).

// @force-gate prefetching
describe('static App Shell prefetch attempt', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  // Deploy the fixture once per scheduler and retain the original test order.
  if (isNextDeploy) {
    testPrefetchStaticShellRequests(next)
    testPrefetchStaticShellCacheEligibility(next)
  }

  describe('when the staticness of the prefetch varies based on a param', () => {
    // The page used cookies in the prefetch for some param values
    // (the ones that don't include 'no-cookies'), but the static hint is still set --
    // it indicates that static prefetches *may* be worthwile, not that they always are.
    // This means we should always attempt a static prefetch first, but fall back to a
    // runtime prefetch if necessary for a certain slug value.

    /**
     * These tests have multiple links with the same href but different prefetch kinds.
     * This wrapper is used to make sure the test explicitly states which prefetch kind
     * it intends to trigger.
     * */
    const linkAccordionSelector = ({
      prefetch,
      href,
    }: {
      prefetch: 'auto' | true
      href: string
    }) => `input[data-prefetch="${prefetch}"][data-link-accordion="${href}"]`

    // NOTE: the case where:
    // - we already have a shell from param Y, but no static prefetch for param X yet
    // - we have a prefetch={true} link for param X, so we need a prefetch, but should attempt a static one first
    // is distinct from when we already start out by revealing a link to param X,
    // (which will give us both the shell and the prefetch in one static response)
    // so we test them separately.

    describe('when a link to a prerendered param where the static prefetch hint is set is revealed first', () => {
      describe('when a link to a prerendered param that does not use cookies in the prefetch is revealed second', () => {
        it('speculative: attempts a static prefetch and does not fall back to a runtime prefetch', async () => {
          let page: Playwright.Page
          const browser = await next.browser('/', {
            beforePageLoad(p: Playwright.Page) {
              page = p
            },
          })
          const act = createRouterAct(page, { includeAppShellRequests: true })

          // Reveal a prefetch-true link to 'no-cookies-in-prefetch', which did not use cookies.
          // The route tree is currently specific to the prerender it was extracted from, so it'll tell us
          // that static prefetches for this route are worthwile.
          await act(async () => {
            await browser
              .elementByCss(
                linkAccordionSelector({
                  href: '/maybe-runtime-prefetch/no-cookies-in-prefetch',
                  prefetch: true,
                })
              )
              .click()
          }, [
            // Initial static prefetch (due to build-time static hint)
            { includes: 'Slug: no-cookies-in-prefetch', kind: 'static' },

            // No runtime requests.
            {
              includes: '',
              kind: 'runtime',
              block: 'reject',
            },
          ])
          // We now have a sufficient shell.

          // Reveal a prefetch-true link to param value 'no-cookies-in-prefetch-2',
          // which did not use cookies in the prefetch either.
          // Based on hints from the first route, we think static prefetches are worthwile.
          await act(async () => {
            await browser
              .elementByCss(
                linkAccordionSelector({
                  href: '/maybe-runtime-prefetch/no-cookies-in-prefetch-2',
                  prefetch: true,
                })
              )
              .click()
          }, [
            // Static prefetch attempt (due to build-time static hint)
            { includes: 'Slug: no-cookies-in-prefetch-2', kind: 'static' },

            // No runtime requests.
            {
              includes: '',
              kind: 'runtime',
              block: 'reject',
            },
          ])

          // When we navigate, we should show the static prefetch content.
          await act(async () => {
            await browser
              .elementByCss(
                'a[href="/maybe-runtime-prefetch/no-cookies-in-prefetch-2"]'
              )
              .click()

            expect(await browser.elementById('param-content').text()).toBe(
              'Slug: no-cookies-in-prefetch-2'
            )
            expect(
              await browser.elementById('maybe-runtime-content').text()
            ).toBe('Runtime data accessed on no-cookies-in-prefetch-2: false')
          }, [{ includes: 'Dynamic content' }])

          expect(await browser.elementById('dynamic-content').text()).toBe(
            'Dynamic content'
          )
        })

        it('does not fall back to a runtime shell', async () => {
          let page: Playwright.Page
          const browser = await next.browser('/', {
            beforePageLoad(p: Playwright.Page) {
              page = p
            },
          })
          const act = createRouterAct(page, { includeAppShellRequests: true })

          // Reveal a prefetch-true link to 'no-cookies-in-prefetch', which did not use cookies
          // in the prefetch.
          // The route tree is currently specific to the prerender it was extracted from, so it'll tell us
          // that static prefetches for the whole route are worthwile.
          await act(async () => {
            await browser
              .elementByCss(
                linkAccordionSelector({
                  href: '/maybe-runtime-prefetch/no-cookies-in-prefetch',
                  prefetch: true,
                })
              )
              .click()
          }, [
            // Initial static prefetch (due to build-time static hint)
            { includes: 'Slug: no-cookies-in-prefetch', kind: 'static' },

            // No runtime requests.
            {
              includes: '',
              kind: 'runtime',
              block: 'reject',
            },
          ])
          // We now have a sufficient shell.

          // Reveal a prefetch-auto link to param value 'no-cookies-in-prefetch-2',
          // which used cookies in the prefetch, but did NOT use them in the shell.
          // This is not a speculative link, so we only need a shell, and we already have
          // a sufficient shell from the first link.
          await act(async () => {
            await browser
              .elementByCss(
                linkAccordionSelector({
                  href: '/maybe-runtime-prefetch/no-cookies-in-prefetch-2',
                  prefetch: 'auto',
                })
              )
              .click()
          }, 'no-requests')

          // When we navigate, we should show the shell.
          await act(async () => {
            await browser
              .elementByCss(
                'a[href="/maybe-runtime-prefetch/no-cookies-in-prefetch-2"]'
              )
              .click()

            expect(await browser.elementById('param-loading').text()).toBe(
              'Loading param content...'
            )
            // We didn't fetch the any param-dependent data for this link.
            expect(await browser.locator('#param-content').count()).toBe(0)
            expect(
              await browser.locator('#maybe-runtime-content-fallback').count()
            ).toBe(0)
          }, [{ includes: 'Dynamic content' }])

          expect(await browser.elementById('dynamic-content').text()).toBe(
            'Dynamic content'
          )
        })
      })

      describe('when a link to a prerendered param that uses cookies in the prefetch is revealed', () => {
        it('speculative: attempts a static prefetch, then falls back to a runtime prefetch', async () => {
          let page: Playwright.Page
          const browser = await next.browser('/', {
            beforePageLoad(p: Playwright.Page) {
              page = p
            },
          })
          const act = createRouterAct(page, { includeAppShellRequests: true })

          // Reveal a prefetch-true link to 'no-cookies-in-prefetch', which did not use cookies.
          // The route tree is currently specific to the prerender it was extracted from, so it'll tell us
          // that static prefetches for this route are worthwile.
          await act(async () => {
            await browser
              .elementByCss(
                linkAccordionSelector({
                  href: '/maybe-runtime-prefetch/no-cookies-in-prefetch',
                  prefetch: true,
                })
              )
              .click()
          }, [
            // Initial static prefetch (due to build-time static hint)
            { includes: 'Slug: no-cookies-in-prefetch', kind: 'static' },

            // No runtime requests.
            {
              includes: '',
              kind: 'runtime',
              block: 'reject',
            },
          ])
          // We now have a sufficient shell.

          // Reveal a prefetch-true link to param value 'yes-cookies-in-prefetch',
          // which DID use cookies in the prefetch (but did not use them in the shell)
          // Based on hints from the first route, we think static prefetches are worthwile.
          await act(async () => {
            await browser
              .elementByCss(
                linkAccordionSelector({
                  href: '/maybe-runtime-prefetch/yes-cookies-in-prefetch',
                  prefetch: true,
                })
              )
              .click()
          }, [
            // Static prefetch attempt (due to build-time static hint)
            { includes: 'Slug: yes-cookies-in-prefetch', kind: 'static' },

            // Runtime prefetch follow-up, because the response indicates
            // that the prefetch needs a runtime request
            {
              includes:
                'Runtime data accessed on yes-cookies-in-prefetch: true',
              kind: 'runtime',
            },
          ])

          // When we navigate, we should show the runtime prefetch content.
          await act(async () => {
            await browser
              .elementByCss(
                'a[href="/maybe-runtime-prefetch/yes-cookies-in-prefetch"]'
              )
              .click()

            expect(await browser.elementById('param-content').text()).toBe(
              'Slug: yes-cookies-in-prefetch'
            )
            expect(
              await browser.elementById('maybe-runtime-content').text()
            ).toBe('Runtime data accessed on yes-cookies-in-prefetch: true')
          }, [{ includes: 'Dynamic content' }])

          expect(
            await browser.elementById('maybe-runtime-content').text()
          ).toBe('Runtime data accessed on yes-cookies-in-prefetch: true')
        })

        it('does not fall back to a runtime shell if only the prefetch used cookies', async () => {
          let page: Playwright.Page
          const browser = await next.browser('/', {
            beforePageLoad(p: Playwright.Page) {
              page = p
            },
          })
          const act = createRouterAct(page, { includeAppShellRequests: true })

          // Reveal a prefetch-true link to 'no-cookies-in-prefetch', which did not use cookies
          // in the prefetch.
          // The route tree is currently specific to the prerender it was extracted from, so it'll tell us
          // that static prefetches for the whole route are worthwile.
          await act(async () => {
            await browser
              .elementByCss(
                linkAccordionSelector({
                  href: '/maybe-runtime-prefetch/no-cookies-in-prefetch',
                  prefetch: true,
                })
              )
              .click()
          }, [
            // Initial static prefetch (due to build-time static hint)
            { includes: 'Slug: no-cookies-in-prefetch', kind: 'static' },

            // No runtime requests.
            {
              includes: '',
              kind: 'runtime',
              block: 'reject',
            },
          ])
          // We now have a sufficient shell.

          // Reveal a prefetch-auto link to param value 'yes-cookies-in-prefetch',
          // which used cookies in the prefetch, but did NOT use them in the shell.
          // This is not a speculative link, so we only need a shell, and we already have
          // a sufficient shell from the first link.
          await act(async () => {
            await browser
              .elementByCss(
                linkAccordionSelector({
                  href: '/maybe-runtime-prefetch/yes-cookies-in-prefetch',
                  prefetch: 'auto',
                })
              )
              .click()
          }, 'no-requests')

          // When we navigate, we should show the shell.
          await act(async () => {
            await browser
              .elementByCss(
                'a[href="/maybe-runtime-prefetch/yes-cookies-in-prefetch"]'
              )
              .click()

            expect(await browser.elementById('param-loading').text()).toBe(
              'Loading param content...'
            )
            // We didn't fetch the any param-dependent data for this link.
            expect(await browser.locator('#param-content').count()).toBe(0)
            expect(
              await browser.locator('#maybe-runtime-content-fallback').count()
            ).toBe(0)
          }, [{ includes: 'Dynamic content' }])

          // The missing runtime data should arrive in the navigation response.
          expect(
            await browser.elementById('maybe-runtime-content').text()
          ).toBe('Runtime data accessed on yes-cookies-in-prefetch: true')
        })
      })
    })

    describe('when a link to a prerendered param where the static hint is not set is revealed first', () => {
      describe('when only a link to a prerendered param that uses cookies in the prefetch is revealed', () => {
        it('immediately uses a runtime prefetch for params that use cookies in the prefetch', async () => {
          let page: Playwright.Page
          const browser = await next.browser('/', {
            beforePageLoad(p: Playwright.Page) {
              page = p
            },
          })
          const act = createRouterAct(page, { includeAppShellRequests: true })

          // Reveal a prefetch-true link to 'no-cookies-in-prefetch', which did not use cookies.
          // The route tree is currently specific to the prerender it was extracted from, so it'll tell us
          // that static prefetches for this route are NOT worthwile.
          await act(async () => {
            await act(async () => {
              await browser
                .elementByCss(
                  linkAccordionSelector({
                    href: '/maybe-runtime-prefetch/yes-cookies-in-prefetch',
                    prefetch: true,
                  })
                )
                .click()
            }, [
              // The shell is static on this route, so we attempt a static
              // request first. It should give us a sufficient shell, but not a
              // sufficient prefetch.
              {
                includes: 'Slug: yes-cookies-in-prefetch',
                kind: 'static',
                block: true,
              },
              // No runtime requests at first
              { includes: '', kind: 'runtime', block: 'reject' },
            ])
          }, [
            // After the static request for the shell, we'll also do a runtime prefetch,
            // as directed by the hint.
            {
              includes:
                'Runtime data accessed on yes-cookies-in-prefetch: true',
              kind: 'runtime',
            },
          ])

          // When we navigate, we should show the runtime prefetch content.
          await act(async () => {
            await browser
              .elementByCss(
                'a[href="/maybe-runtime-prefetch/yes-cookies-in-prefetch"]'
              )
              .click()

            expect(await browser.elementById('param-content').text()).toBe(
              'Slug: yes-cookies-in-prefetch'
            )
            expect(
              await browser.elementById('maybe-runtime-content').text()
            ).toBe('Runtime data accessed on yes-cookies-in-prefetch: true')
          }, [{ includes: 'Dynamic content' }])

          expect(
            await browser.elementById('maybe-runtime-content').text()
          ).toBe('Runtime data accessed on yes-cookies-in-prefetch: true')
        })

        it('does not fall back to a runtime shell if only the prefetch used cookies', async () => {
          let page: Playwright.Page
          const browser = await next.browser('/', {
            beforePageLoad(p: Playwright.Page) {
              page = p
            },
          })
          const act = createRouterAct(page, { includeAppShellRequests: true })

          // Reveal a prefetch-auto link to 'yes-cookies-in-prefetch', which DID use cookies
          // in the prefetch (but not in the shell).
          // The route tree is currently specific to the prerender it was extracted from, so it'll tell us
          // that static prefetches for this route are NOT worthwile.
          await act(
            async () => {
              // Expected behavior
              await act(async () => {
                await browser
                  .elementByCss(
                    linkAccordionSelector({
                      href: '/maybe-runtime-prefetch/yes-cookies-in-prefetch',
                      prefetch: 'auto',
                    })
                  )
                  .click()
              }, [
                // We should fetch the shell using a static request, because
                // the shell doesn't use runtime data.
                {
                  includes: 'Slug: yes-cookies-in-prefetch',
                  kind: 'static',
                  block: true,
                },
                {
                  includes: '',
                  kind: 'runtime',
                  block: 'reject',
                },
              ])
            },
            // We should not do any more requests, because we have a sufficient shell.
            'no-requests'
          )

          // When we navigate, we should show the shell.
          await act(async () => {
            await browser
              .elementByCss(
                'a[href="/maybe-runtime-prefetch/yes-cookies-in-prefetch"]'
              )
              .click()

            // Only the shell is kept from the static prefetch, so the
            // param-dependent content isn't here yet. See the comment in
            // "uses a static app shell for a partial segment that calls
            // runtime APIs after prefetch()".
            expect(await browser.elementById('param-loading').text()).toBe(
              'Loading param content...'
            )
          }, [
            { includes: 'Slug: yes-cookies-in-prefetch' },
            { includes: 'Dynamic content' },
          ])

          // The missing runtime content should arrive in the navigation response.
          expect(
            await browser.elementById('maybe-runtime-content').text()
          ).toBe('Runtime data accessed on yes-cookies-in-prefetch: true')

          expect(await browser.elementById('dynamic-content').text()).toBe(
            'Dynamic content'
          )
        })
      })
      describe('when a link to a prerendered param that does not use cookies in the prefetch is revealed second', () => {
        // FIXME: Flaky test
        // @force-gate !deploy
        it('[FAILING] speculative: attempts a static prefetch and does not fall back to a runtime prefetch', async () => {
          let page: Playwright.Page
          const browser = await next.browser('/', {
            beforePageLoad(p: Playwright.Page) {
              page = p
            },
          })
          const act = createRouterAct(page, { includeAppShellRequests: true })

          // Reveal a prefetch-auto link to 'yes-cookies-in-prefetch', which DID use cookies
          // in the prefetch (but not in the shell).
          // The route tree is currently specific to the prerender it was extracted from, so it'll tell us
          // that static prefetches for this route are NOT worthwile.
          await act(
            async () => {
              // Expected behavior
              await act(async () => {
                await browser
                  .elementByCss(
                    linkAccordionSelector({
                      href: '/maybe-runtime-prefetch/yes-cookies-in-prefetch',
                      prefetch: 'auto',
                    })
                  )
                  .click()
              }, [
                // We should fetch the shell using a static request, because
                // the shell doesn't use runtime data.
                {
                  includes: 'Slug: yes-cookies-in-prefetch',
                  kind: 'static',
                  block: true,
                },
                {
                  includes: '',
                  kind: 'runtime',
                  block: 'reject',
                },
              ])
            },
            // We should not do any more requests, because we have a sufficient shell.
            'no-requests'
          )

          // Reveal a prefetch-true link to 'no-cookies-in-prefetch', which did not use cookies
          // in the prefetch.
          if (REPRODUCE_UNNECESSARY_RUNTIME_PREFETCH) {
            // Expected behavior
            await act(async () => {
              await browser
                .elementByCss(
                  linkAccordionSelector({
                    href: '/maybe-runtime-prefetch/no-cookies-in-prefetch',
                    prefetch: true,
                  })
                )
                .click()
            }, [
              // We should attempt a static prefetch first, because the first route's
              // lack of static prefetch hint only indicates that it's not worth attempting
              // a static prefetch for THAT param value, not all param values.
              {
                includes: 'Slug: no-cookies-in-prefetch',
                kind: 'static',
              },
              // This param does not use cookies in the prefetch, so we should not
              // follow-up with a runtime prefetch.
              {
                includes: '',
                kind: 'runtime',
                block: 'reject',
              },
            ])
          } else {
            // Actual behavior
            await act(async () => {
              await browser
                .elementByCss(
                  linkAccordionSelector({
                    href: '/maybe-runtime-prefetch/no-cookies-in-prefetch',
                    prefetch: true,
                  })
                )
                .click()
            }, [
              // FAILING: The static prefetch hint is not set on the first route we fetched,
              // so we won't attempt a static prefetch for this one either even though we should.
              {
                includes: 'Slug: no-cookies-in-prefetch',
                kind: 'runtime',
              },
              {
                includes: 'Slug: no-cookies-in-prefetch',
                kind: 'static',
                block: 'reject',
              },
            ])
          }

          // When we navigate, we should show the prefetch.
          await act(async () => {
            await browser
              .elementByCss(
                'a[href="/maybe-runtime-prefetch/no-cookies-in-prefetch"]'
              )
              .click()

            expect(await browser.elementById('param-content').text()).toBe(
              'Slug: no-cookies-in-prefetch'
            )
            expect(
              await browser.elementById('maybe-runtime-content').text()
            ).toBe('Runtime data accessed on no-cookies-in-prefetch: false')
          }, [{ includes: 'Dynamic content' }])

          expect(await browser.elementById('dynamic-content').text()).toBe(
            'Dynamic content'
          )
        })

        it('does not fall back to a runtime shell if only the prefetch used cookies', async () => {
          let page: Playwright.Page
          const browser = await next.browser('/', {
            beforePageLoad(p: Playwright.Page) {
              page = p
            },
          })
          const act = createRouterAct(page, {
            includeAppShellRequests: true,
          })

          // Reveal a prefetch-auto link to 'yes-cookies-in-prefetch', which DID use cookies
          // in the prefetch.
          // The route tree is currently specific to the prerender it was extracted from, so it'll tell us
          // that static prefetches for this route are NOT worthwile.
          await act(
            async () => {
              // Expected behavior
              await act(async () => {
                await browser
                  .elementByCss(
                    linkAccordionSelector({
                      href: '/maybe-runtime-prefetch/yes-cookies-in-prefetch',
                      prefetch: 'auto',
                    })
                  )
                  .click()
              }, [
                // We should fetch the shell using a static request, because
                // the shell doesn't use runtime data.
                {
                  includes: 'Slug: yes-cookies-in-prefetch',
                  kind: 'static',
                  block: true,
                },
                {
                  includes: '',
                  kind: 'runtime',
                  block: 'reject',
                },
              ])
            },
            // We should not do any more requests, because we have a sufficient shell.
            'no-requests'
          )

          // Reveal a prefetch-auto link to 'no-cookies-in-prefetch', which did not use cookies
          // in the prefetch.
          await act(
            async () => {
              await browser
                .elementByCss(
                  linkAccordionSelector({
                    href: '/maybe-runtime-prefetch/no-cookies-in-prefetch',
                    prefetch: 'auto',
                  })
                )
                .click()
            },
            // We only need a shell, which was fetched when we revealed the first link.
            'no-requests'
          )

          // When we navigate, we should show the shell.
          await act(async () => {
            await browser
              .elementByCss(
                'a[href="/maybe-runtime-prefetch/no-cookies-in-prefetch"]'
              )
              .click()

            expect(await browser.elementById('param-loading').text()).toBe(
              'Loading param content...'
            )
            // We didn't fetch the any param-dependent data for this link.
            expect(await browser.locator('#param-content').count()).toBe(0)
            expect(
              await browser.locator('#maybe-runtime-content-fallback').count()
            ).toBe(0)
          }, [{ includes: 'Dynamic content' }])

          // The missing param-dependent content should arrive in the navigation response.
          expect(
            await browser.elementById('maybe-runtime-content').text()
          ).toBe('Runtime data accessed on no-cookies-in-prefetch: false')

          expect(await browser.elementById('dynamic-content').text()).toBe(
            'Dynamic content'
          )
        })
      })
    })

    // The legacy Vercel builder does not implement the Cache Components shell
    // eligibility and upgrade behavior asserted here.
    // @force-gate !deploy || adapter
    describe('when a link to a non-prerendered param is revealed first', () => {
      beforeAll(async () => {
        // Trigger an ISR prerender for the new param value.
        await next.fetch(
          '/maybe-runtime-prefetch/yes-cookies-in-prefetch-not-prerendered'
        )

        let page: Playwright.Page
        const browser = await next.browser('/', {
          beforePageLoad(p: Playwright.Page) {
            page = p
          },
        })
        const act = createRouterAct(page, { includeAppShellRequests: true })

        // Wait until the client router gets the result of the ISR prerender instead of the fallback.
        let attemptCount = 0
        await retry(
          async () => {
            // Force a new prefetch by refreshing --
            // the client's ISR retry loop is hard to assert on with `act()`.
            if (attemptCount > 0) {
              await browser.refresh()
            }

            try {
              await act(async () => {
                await browser
                  .elementByCss(
                    linkAccordionSelector({
                      href: '/maybe-runtime-prefetch/yes-cookies-in-prefetch-not-prerendered',
                      prefetch: 'auto',
                    })
                  )
                  .click()
              }, [
                {
                  includes: 'Slug: yes-cookies-in-prefetch-not-prerendered',
                  kind: 'static',
                },
              ])
            } finally {
              attemptCount++
            }
          },
          10_000,
          1_000,
          'wait for ISR prerender to finish'
        )
      })

      it('attempts a static prefetch before falling back to a runtime prefetch', async () => {
        let page: Playwright.Page
        const browser = await next.browser('/', {
          beforePageLoad(p: Playwright.Page) {
            page = p
          },
        })
        const act = createRouterAct(page, { includeAppShellRequests: true })

        // Reveal a prefetch-true link to 'yes-cookies-in-prefetch-not-prerendered',
        // which did uses cookies in the prefetch, but was not prerendered at build.
        // ISR prerenders use the shared build-time hints for the route, which say that
        // static prefetches may be worthwile.
        await act(async () => {
          await act(async () => {
            await browser
              .elementByCss(
                linkAccordionSelector({
                  href: '/maybe-runtime-prefetch/yes-cookies-in-prefetch-not-prerendered',
                  prefetch: true,
                })
              )
              .click()
          }, [
            // Due to the route-level static hint, we start out with a static prefetch.
            {
              includes: 'Slug: yes-cookies-in-prefetch-not-prerendered',
              kind: 'static',
              block: true,
            },
            {
              includes: '',
              kind: 'runtime',
              block: 'reject',
            },
          ])
        }, [
          // We should follow up with a runtime prefetch, because the static prefetch
          // turned out to be insufficient.
          {
            includes:
              'Runtime data accessed on yes-cookies-in-prefetch-not-prerendered: true',
            kind: 'runtime',
          },
        ])

        // When we navigate, we should show the runtime prefetch content.
        await act(async () => {
          await browser
            .elementByCss(
              'a[href="/maybe-runtime-prefetch/yes-cookies-in-prefetch-not-prerendered"]'
            )
            .click()

          expect(await browser.elementById('param-content').text()).toBe(
            'Slug: yes-cookies-in-prefetch-not-prerendered'
          )
          expect(
            await browser.elementById('maybe-runtime-content').text()
          ).toBe(
            'Runtime data accessed on yes-cookies-in-prefetch-not-prerendered: true'
          )
        }, [{ includes: 'Dynamic content' }])

        expect(await browser.elementById('maybe-runtime-content').text()).toBe(
          'Runtime data accessed on yes-cookies-in-prefetch-not-prerendered: true'
        )
      })

      it('does not fall back to a runtime shell if only the prefetch used cookies', async () => {
        let page: Playwright.Page
        const browser = await next.browser('/', {
          beforePageLoad(p: Playwright.Page) {
            page = p
          },
        })
        const act = createRouterAct(page, { includeAppShellRequests: true })

        // Reveal a prefetch-auto link to 'no-cookies-in-prefetch', which did not use cookies
        // in the prefetch.
        // The route tree is currently specific to the prerender it was extracted from, so it'll tell us
        // that static prefetches for this route are NOT worthwile.
        await act(
          async () => {
            await act(async () => {
              await browser
                .elementByCss(
                  linkAccordionSelector({
                    href: '/maybe-runtime-prefetch/yes-cookies-in-prefetch-not-prerendered',
                    prefetch: 'auto',
                  })
                )
                .click()
            }, [
              // Due to the route-level static hint, we start out with a static prefetch.
              {
                includes: 'Slug: yes-cookies-in-prefetch-not-prerendered',
                kind: 'static',
                block: true,
              },
              {
                includes: '',
                kind: 'runtime',
                block: 'reject',
              },
            ])
          },
          // We should not do any more requests, because we have a sufficient shell.
          'no-requests'
        )

        // When we navigate, we should show the shell.
        await act(async () => {
          await browser
            .elementByCss(
              'a[href="/maybe-runtime-prefetch/yes-cookies-in-prefetch-not-prerendered"]'
            )
            .click()

          // Only the shell is kept from the static prefetch, so the
          // param-dependent content isn't here yet. See the comment in
          // "uses a static app shell for a partial segment that calls runtime
          // APIs after prefetch()".
          expect(await browser.elementById('param-loading').text()).toBe(
            'Loading param content...'
          )
        }, [
          { includes: 'Slug: yes-cookies-in-prefetch-not-prerendered' },
          { includes: 'Dynamic content' },
        ])

        // The missing runtime data should arrive in the navigation response.
        expect(await browser.elementById('maybe-runtime-content').text()).toBe(
          'Runtime data accessed on yes-cookies-in-prefetch-not-prerendered: true'
        )
      })
    })
  })

  if (isNextDeploy) {
    testPrefetchStaticShellEnsureStatic(next)
  }
})
