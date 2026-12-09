import {
  expectNoBuildValidationErrors,
  extractBuildValidationError,
} from 'e2e-utils/instant-validation'
import type { InstantValidationCaseContext } from './instant-validation/harness.util'

type ExcludedCacheGroup =
  | 'all'
  | 'invalid-short-stale-time'
  | 'short-stale-time-with-suspense'
  | 'non-prerenderable'

export function registerAppShellExcludedCacheTests(
  ctx: InstantValidationCaseContext,
  group: ExcludedCacheGroup
) {
  const {
    isNextDev,
    navigateTo,
    warmCachesAndNavigateTo,
    restartDevServerToEnsureColdCaches,
    expectNoDevValidationErrors,
    getInstantInsight,
    prerender,
  } = ctx

  describe('app shell validation', () => {
    describe('excluded caches', () => {
      if (group === 'all' || group === 'invalid-short-stale-time') {
        describe('invalid - unguarded cache with a shorter-than-shell staleTime', () => {
          // Caches with `stale < MIN_SHELL_STALE` are not allowed in app shells
          // (although they are allowed in runtime prefetches).

          // TODO(app-shells): We're reporting caches that only resolve in a prefetch
          // as URL data (same as `prefetch()`) which is a bit misleading.
          // The suggested fixes might also be confusing, because they don't mention
          // that increasing `stale` would help.
          // We should improve this.

          beforeEach(async () => {
            await restartDevServerToEnsureColdCaches()
          })

          const routeInBrowser = '/shells/invalid-non-shell-cache'
          const routeInBuild = '/shells/(default)/invalid-non-shell-cache'

          it('with cold caches', async () => {
            if (isNextDev) {
              const browser = await navigateTo(routeInBrowser)
              expect(await getInstantInsight(browser)).toMatchInlineSnapshot(`
                 {
                   "cause": [
                     {
                       "label": "Caused by: Instant Validation",
                       "source": "app/shells/(default)/invalid-non-shell-cache/page.tsx (4:33) @ instant
                 > 4 | export const instant: Instant = {
                     |                                 ^",
                       "stack": [
                         "instant app/shells/(default)/invalid-non-shell-cache/page.tsx (4:33)",
                         "Set.forEach <anonymous>",
                       ],
                     },
                   ],
                   "description": "Next.js encountered URL data outside of Suspense.",
                   "environmentLabel": "Server",
                   "label": "Instant",
                   "source": "app/shells/(default)/invalid-non-shell-cache/page.tsx (23:9) @ PrefetchContent
                 > 23 |   await nonShellCache()
                      |         ^",
                   "stack": [
                     "PrefetchContent app/shells/(default)/invalid-non-shell-cache/page.tsx (23:9)",
                     "Page app/shells/(default)/invalid-non-shell-cache/page.tsx (17:7)",
                   ],
                 }
                `)
            } else {
              const result = await prerender(routeInBuild)
              expect(extractBuildValidationError(result.cliOutput))
                .toMatchInlineSnapshot(`
                    "Error: Route "/shells/invalid-non-shell-cache": Next.js encountered URL data during prerendering or a navigation.

                    \`params\` or \`searchParams\` accessed outside of \`<Suspense>\` may prevent the navigation from being instant, leading to a slower user experience.

                    Ways to fix this:
                      - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                      - [block] Set \`export const instant = false\` to allow a blocking route

                    Learn more: https://nextjs.org/docs/messages/instant-shell-url-data
                        at main (<anonymous>)
                        at body (<anonymous>)
                        at html (<anonymous>)
                    Build-time instant validation failed for route "/shells/invalid-non-shell-cache".
                    To get a more detailed stack trace and pinpoint the issue, try one of the following:
                      - Start the app in development mode by running \`next dev\`, then open "/shells/invalid-non-shell-cache" in your browser to investigate the error.
                      - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
                    Stopping prerender due to instant validation errors."
                  `)
              expect(result.exitCode).toBe(1)
            }
          })
          if (isNextDev) {
            it('with warm caches', async () => {
              const browser = await warmCachesAndNavigateTo(routeInBrowser)

              expect(await getInstantInsight(browser)).toMatchInlineSnapshot(`
                 {
                   "cause": [
                     {
                       "label": "Caused by: Instant Validation",
                       "source": "app/shells/(default)/invalid-non-shell-cache/page.tsx (4:33) @ instant
                 > 4 | export const instant: Instant = {
                     |                                 ^",
                       "stack": [
                         "instant app/shells/(default)/invalid-non-shell-cache/page.tsx (4:33)",
                         "Set.forEach <anonymous>",
                       ],
                     },
                   ],
                   "description": "Next.js encountered URL data outside of Suspense.",
                   "environmentLabel": "Server",
                   "label": "Instant",
                   "source": "app/shells/(default)/invalid-non-shell-cache/page.tsx (23:9) @ PrefetchContent
                 > 23 |   await nonShellCache()
                      |         ^",
                   "stack": [
                     "PrefetchContent app/shells/(default)/invalid-non-shell-cache/page.tsx (23:9)",
                     "Page app/shells/(default)/invalid-non-shell-cache/page.tsx (17:7)",
                   ],
                 }
                `)
            })
          }
        })
      }

      if (group === 'all' || group === 'short-stale-time-with-suspense') {
        describe('valid - cache with a shorter-than-shell staleTime with suspense', () => {
          beforeEach(async () => {
            await restartDevServerToEnsureColdCaches()
          })

          const routeInBrowser = '/shells/valid-non-shell-cache'
          const routeInBuild = '/shells/(default)/valid-non-shell-cache'

          it('with cold caches', async () => {
            if (isNextDev) {
              const browser = await navigateTo(routeInBrowser)
              await expectNoDevValidationErrors(browser, await browser.url())
            } else {
              const result = await prerender(routeInBuild)
              expectNoBuildValidationErrors(result)
            }
          })
          if (isNextDev) {
            it('with warm caches', async () => {
              const browser = await warmCachesAndNavigateTo(routeInBrowser)
              await expectNoDevValidationErrors(browser, await browser.url())
            })
          }
        })
      }

      if (group === 'all' || group === 'non-prerenderable') {
        describe('valid - unguarded non-prerenderable cache', () => {
          // Caches with `expire < MIN_PRERENDERABLE_EXPIRE` are not allowed
          // in static prerenders, but they're allowed in runtime prerenders,
          // so they can be used in runtime app shells.
          beforeEach(async () => {
            await restartDevServerToEnsureColdCaches()
          })

          const routeInBrowser = '/shells/valid-non-prerenderable-cache'
          const routeInBuild = '/shells/(default)/valid-non-prerenderable-cache'

          it('with cold caches', async () => {
            if (isNextDev) {
              const browser = await navigateTo(routeInBrowser)
              await expectNoDevValidationErrors(browser, await browser.url())
            } else {
              const result = await prerender(routeInBuild)
              expectNoBuildValidationErrors(result)
            }
          })
          if (isNextDev) {
            it('with warm caches', async () => {
              const browser = await warmCachesAndNavigateTo(routeInBrowser)
              await expectNoDevValidationErrors(browser, await browser.url())
            })
          }
        })
      }
    })
  })
}
