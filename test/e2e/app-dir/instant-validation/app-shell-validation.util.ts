import {
  expectNoBuildValidationErrors,
  extractBuildValidationError,
  getDevCliValidationOutput,
} from 'e2e-utils/instant-validation'
import { type InstantValidationCaseContext } from './harness.util'

export function registerAppShellValidationTests(
  ctx: InstantValidationCaseContext
) {
  const {
    isNextDev,
    isClientNav,
    navigateTo,
    warmCachesAndNavigateTo,
    restartDevServerToEnsureColdCaches,
    expectNoDevValidationErrors,
    getInstantInsight,
    getCliOutputSinceMark,
    prerender,
  } = ctx

  describe('app shell validation', () => {
    it('valid - session data is allowed in a shell', async () => {
      if (isNextDev) {
        const browser = await navigateTo('/shells/valid-session-only')
        await expectNoDevValidationErrors(browser, await browser.url())
      } else {
        const result = await prerender('/shells/(default)/valid-session-only')
        expectNoBuildValidationErrors(result)
      }
    })

    it('valid - session data is allowed in a shell (with dynamic data)', async () => {
      if (isNextDev) {
        const browser = await navigateTo('/shells/valid-session-with-dynamic')
        await expectNoDevValidationErrors(browser, await browser.url())
      } else {
        const result = await prerender(
          '/shells/(default)/valid-session-with-dynamic'
        )
        expectNoBuildValidationErrors(result)
      }
    })

    it('valid - static params guarded by suspense in a shell', async () => {
      if (isNextDev) {
        const browser = await navigateTo('/shells/valid-static-with-gsp/123')
        await expectNoDevValidationErrors(browser, await browser.url())
      } else {
        const result = await prerender(
          '/shells/(default)/valid-static-with-gsp/[slug]'
        )
        expectNoBuildValidationErrors(result)
      }
    })

    it('valid - instant = false in a "use cache" layout opts out of static shell validation', async () => {
      if (isNextDev) {
        const browser = await navigateTo(
          '/shells/valid-use-cache-instant-false'
        )
        await expectNoDevValidationErrors(browser, await browser.url())
      } else {
        const result = await prerender(
          '/shells/(default)/valid-use-cache-instant-false'
        )
        expectNoBuildValidationErrors(result)
      }
    })

    it('invalid - unguarded params in a runtime-prefetchable shell', async () => {
      if (isNextDev) {
        const browser = await navigateTo('/shells/invalid-runtime-params/123')
        expect(await getInstantInsight(browser)).toMatchInlineSnapshot(`
           {
             "cause": [
               {
                 "label": "Caused by: Instant Validation",
                 "source": "app/shells/(default)/invalid-runtime-params/[slug]/page.tsx (3:33) @ instant
           > 3 | export const instant: Instant = {
               |                                 ^",
                 "stack": [
                   "instant app/shells/(default)/invalid-runtime-params/[slug]/page.tsx (3:33)",
                   "Set.forEach <anonymous>",
                 ],
               },
             ],
             "description": "Next.js encountered URL data outside of Suspense.",
             "environmentLabel": "Server",
             "label": "Instant",
             "source": "app/shells/(default)/invalid-runtime-params/[slug]/page.tsx (28:3) @ LinkData
           > 28 |   await params
                |   ^",
             "stack": [
               "LinkData app/shells/(default)/invalid-runtime-params/[slug]/page.tsx (28:3)",
               "Page app/shells/(default)/invalid-runtime-params/[slug]/page.tsx (22:7)",
             ],
           }
          `)
      } else {
        const result = await prerender(
          '/shells/(default)/invalid-runtime-params/[slug]'
        )
        // TODO(app-shells): Verify fallback params in build validation.
        //
        // This assertion can pass even if
        // `workUnitStore.stagedFallbackParams` is missing. Without that set,
        // validation treats these params as static. Partial Prefetching still
        // delays them to the runtime stage, so the expected error does not
        // detect the missing fallback params.

        expect(extractBuildValidationError(result.cliOutput))
          .toMatchInlineSnapshot(`
             "Error: Route "/shells/invalid-runtime-params/[slug]": Next.js encountered URL data during prerendering or a navigation.

             \`params\` or \`searchParams\` accessed outside of \`<Suspense>\` may prevent the navigation from being instant, leading to a slower user experience.

             Ways to fix this:
               - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
               - [block] Set \`export const instant = false\` to allow a blocking route

             Learn more: https://nextjs.org/docs/messages/instant-shell-url-data
                 at main (<anonymous>)
                 at body (<anonymous>)
                 at html (<anonymous>)
             Build-time instant validation failed for route "/shells/invalid-runtime-params/[slug]".
             To get a more detailed stack trace and pinpoint the issue, try one of the following:
               - Start the app in development mode by running \`next dev\`, then open "/shells/invalid-runtime-params/[slug]" in your browser to investigate the error.
               - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
             Stopping prerender due to instant validation errors."
            `)
        expect(result.exitCode).toBe(1)
      }
    })

    it('invalid - unguarded search params in a runtime-prefetchable shell', async () => {
      if (isNextDev) {
        const browser = await navigateTo(
          '/shells/invalid-runtime-searchparams?foo=bar'
        )
        if (isClientNav) {
          // TODO(app-shells): redbox is flaky and sometimes doesn't appear even though validation runs.
          // as a stopgap, we assert on CLI output instead
          // await expect(browser).toDisplayCollapsedRedbox(`...`)
          expect(
            await getDevCliValidationOutput(
              await browser.url(),
              getCliOutputSinceMark
            )
          ).toMatchInlineSnapshot(`
               "Error: Route "/shells/invalid-runtime-searchparams": Next.js encountered URL data during prerendering or a navigation.

               \`params\` or \`searchParams\` accessed outside of \`<Suspense>\` may prevent the navigation from being instant, leading to a slower user experience.

               Ways to fix this:
                 - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/instant-shell-url-data
                   at LinkData (app/shells/(default)/invalid-runtime-searchparams/page.tsx:27:3)
                   at Page (app/shells/(default)/invalid-runtime-searchparams/page.tsx:17:7)
                 25 |   searchParams: Promise<Record<string, string | string[]>>
                 26 | }) {
               > 27 |   await searchParams
                    |   ^
                 28 |   return <div>Link data - search params</div>
                 29 | }
                 30 | {
                 [cause]: Instant Validation:  
                     at instant (app/shells/(default)/invalid-runtime-searchparams/page.tsx:3:33)
                   1 | import { Instant } from 'next'
                   2 |
                 > 3 | export const instant: Instant = {
                     |                                 ^
                   4 |   level: 'experimental-error',
                   5 |   unstable_samples: [{ searchParams: {} }],
                   6 | }
               }"
              `)
        } else {
          expect(await getInstantInsight(browser)).toMatchInlineSnapshot(`
             {
               "cause": [
                 {
                   "label": "Caused by: Instant Validation",
                   "source": "app/shells/(default)/invalid-runtime-searchparams/page.tsx (3:33) @ instant
             > 3 | export const instant: Instant = {
                 |                                 ^",
                   "stack": [
                     "instant app/shells/(default)/invalid-runtime-searchparams/page.tsx (3:33)",
                     "Set.forEach <anonymous>",
                   ],
                 },
               ],
               "description": "Next.js encountered URL data outside of Suspense.",
               "environmentLabel": "Server",
               "label": "Instant",
               "source": "app/shells/(default)/invalid-runtime-searchparams/page.tsx (27:3) @ LinkData
             > 27 |   await searchParams
                  |   ^",
               "stack": [
                 "LinkData app/shells/(default)/invalid-runtime-searchparams/page.tsx (27:3)",
                 "Page app/shells/(default)/invalid-runtime-searchparams/page.tsx (17:7)",
               ],
             }
            `)
        }
      } else {
        const result = await prerender(
          '/shells/(default)/invalid-runtime-searchparams'
        )
        expect(extractBuildValidationError(result.cliOutput))
          .toMatchInlineSnapshot(`
             "Error: Route "/shells/invalid-runtime-searchparams": Next.js encountered URL data during prerendering or a navigation.

             \`params\` or \`searchParams\` accessed outside of \`<Suspense>\` may prevent the navigation from being instant, leading to a slower user experience.

             Ways to fix this:
               - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
               - [block] Set \`export const instant = false\` to allow a blocking route

             Learn more: https://nextjs.org/docs/messages/instant-shell-url-data
                 at main (<anonymous>)
                 at body (<anonymous>)
                 at html (<anonymous>)
             Build-time instant validation failed for route "/shells/invalid-runtime-searchparams".
             To get a more detailed stack trace and pinpoint the issue, try one of the following:
               - Start the app in development mode by running \`next dev\`, then open "/shells/invalid-runtime-searchparams" in your browser to investigate the error.
               - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
             Stopping prerender due to instant validation errors."
            `)
        expect(result.exitCode).toBe(1)
      }
    })

    it('invalid - unguarded static params in metadata', async () => {
      if (isNextDev) {
        const browser = await navigateTo(
          '/shells/invalid-static-with-gsp-metadata/123'
        )

        expect(await getInstantInsight(browser)).toMatchInlineSnapshot(`
           {
             "cause": [
               {
                 "label": "Caused by: Instant Validation",
                 "source": "app/shells/(default)/invalid-static-with-gsp-metadata/[slug]/page.tsx (3:33) @ instant
           > 3 | export const instant: Instant = {
               |                                 ^",
                 "stack": [
                   "instant app/shells/(default)/invalid-static-with-gsp-metadata/[slug]/page.tsx (3:33)",
                   "Set.forEach <anonymous>",
                 ],
               },
             ],
             "description": "Next.js encountered URL data in generateMetadata().",
             "environmentLabel": "Server",
             "label": "Blocking Route",
             "source": "app/shells/(default)/invalid-static-with-gsp-metadata/[slug]/page.tsx (19:3) @ Module.generateMetadata
           > 19 |   await params
                |   ^",
             "stack": [
               "Module.generateMetadata app/shells/(default)/invalid-static-with-gsp-metadata/[slug]/page.tsx (19:3)",
             ],
           }
          `)
      } else {
        const result = await prerender(
          '/shells/(default)/invalid-static-with-gsp-metadata/[slug]'
        )
        // expect(
        //   extractBuildValidationError(result.cliOutput)
        // ).toMatchInlineSnapshot(`...`)
        // expect(result.exitCode).toBe(1)

        // TODO(app-shells): The build errors here with a confusing error before we get to instant validation.
        // This should be improved.
        expect(result.cliOutput).toContain(
          `Route "/shells/invalid-static-with-gsp-metadata/[slug]": Next.js encountered uncached or runtime data in \`generateMetadata()\`.`
        )
        expect(result.exitCode).toBe(1)
      }
    })

    it('invalid - unguarded static params in a shell', async () => {
      if (isNextDev) {
        const browser = await navigateTo('/shells/invalid-static-with-gsp/123')
        expect(await getInstantInsight(browser)).toMatchInlineSnapshot(`
           {
             "cause": [
               {
                 "label": "Caused by: Instant Validation",
                 "source": "app/shells/(default)/invalid-static-with-gsp/[slug]/page.tsx (3:33) @ instant
           > 3 | export const instant: Instant = {
               |                                 ^",
                 "stack": [
                   "instant app/shells/(default)/invalid-static-with-gsp/[slug]/page.tsx (3:33)",
                   "Set.forEach <anonymous>",
                 ],
               },
             ],
             "description": "Next.js encountered URL data outside of Suspense.",
             "environmentLabel": "Server",
             "label": "Instant",
             "source": "app/shells/(default)/invalid-static-with-gsp/[slug]/page.tsx (31:20) @ LinkData
           > 31 |   const { slug } = await params
                |                    ^",
             "stack": [
               "LinkData app/shells/(default)/invalid-static-with-gsp/[slug]/page.tsx (31:20)",
               "Page app/shells/(default)/invalid-static-with-gsp/[slug]/page.tsx (25:7)",
             ],
           }
          `)
      } else {
        const result = await prerender(
          '/shells/(default)/invalid-static-with-gsp/[slug]'
        )
        expect(extractBuildValidationError(result.cliOutput))
          .toMatchInlineSnapshot(`
             "Error: Route "/shells/invalid-static-with-gsp/[slug]": Next.js encountered URL data during prerendering or a navigation.

             \`params\` or \`searchParams\` accessed outside of \`<Suspense>\` may prevent the navigation from being instant, leading to a slower user experience.

             Ways to fix this:
               - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
               - [block] Set \`export const instant = false\` to allow a blocking route

             Learn more: https://nextjs.org/docs/messages/instant-shell-url-data
                 at main (<anonymous>)
                 at body (<anonymous>)
                 at html (<anonymous>)
             Build-time instant validation failed for route "/shells/invalid-static-with-gsp/[slug]".
             To get a more detailed stack trace and pinpoint the issue, try one of the following:
               - Start the app in development mode by running \`next dev\`, then open "/shells/invalid-static-with-gsp/[slug]" in your browser to investigate the error.
               - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
             Stopping prerender due to instant validation errors."
            `)
        expect(result.exitCode).toBe(1)
      }
    })

    describe('excluded caches', () => {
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
    })

    it('invalid - unguarded navigation() in a shell', async () => {
      if (isNextDev) {
        const browser = await navigateTo(
          '/shells/invalid-navigation-without-suspense'
        )
        expect(await getInstantInsight(browser)).toMatchInlineSnapshot(`
           {
             "cause": [
               {
                 "label": "Caused by: Instant Validation",
                 "source": "app/shells/(default)/invalid-navigation-without-suspense/page.tsx (4:33) @ instant
           > 4 | export const instant: Instant = {
               |                                 ^",
                 "stack": [
                   "instant app/shells/(default)/invalid-navigation-without-suspense/page.tsx (4:33)",
                   "Set.forEach <anonymous>",
                 ],
               },
             ],
             "description": "Next.js encountered navigation() outside of Suspense.",
             "environmentLabel": "Server",
             "label": "Instant",
             "source": "app/shells/(default)/invalid-navigation-without-suspense/page.tsx (23:19) @ NavigationContent
           > 23 |   await navigation()
                |                   ^",
             "stack": [
               "NavigationContent app/shells/(default)/invalid-navigation-without-suspense/page.tsx (23:19)",
               "Page app/shells/(default)/invalid-navigation-without-suspense/page.tsx (17:7)",
             ],
           }
          `)
      } else {
        const result = await prerender(
          '/shells/(default)/invalid-navigation-without-suspense'
        )
        expect(extractBuildValidationError(result.cliOutput))
          .toMatchInlineSnapshot(`
           "Error: Route "/shells/invalid-navigation-without-suspense": Next.js encountered \`navigation()\` during prerendering or a navigation.

           \`navigation()\` called outside of \`<Suspense>\` may prevent the navigation from being instant, leading to a slower user experience.

           Ways to fix this:
             - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the component that calls \`navigation()\`
             - [block] Set \`export const instant = false\` to allow a blocking route

           Learn more: https://nextjs.org/docs/messages/instant-navigation-stage
               at main (<anonymous>)
               at body (<anonymous>)
               at html (<anonymous>)
           Build-time instant validation failed for route "/shells/invalid-navigation-without-suspense".
           To get a more detailed stack trace and pinpoint the issue, try one of the following:
             - Start the app in development mode by running \`next dev\`, then open "/shells/invalid-navigation-without-suspense" in your browser to investigate the error.
             - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
           Stopping prerender due to instant validation errors."
          `)
        expect(result.exitCode).toBe(1)
      }
    })

    it('valid - navigation() with suspense in a shell', async () => {
      if (isNextDev) {
        const browser = await navigateTo(
          '/shells/valid-navigation-with-suspense'
        )
        await expectNoDevValidationErrors(browser, await browser.url())
      } else {
        const result = await prerender(
          '/shells/(default)/valid-navigation-with-suspense'
        )
        expectNoBuildValidationErrors(result)
      }
    })

    it('invalid - unguarded prefetch() in a shell', async () => {
      if (isNextDev) {
        const browser = await navigateTo(
          '/shells/invalid-prefetch-without-suspense'
        )
        expect(await getInstantInsight(browser)).toMatchInlineSnapshot(`
           {
             "cause": [
               {
                 "label": "Caused by: Instant Validation",
                 "source": "app/shells/(default)/invalid-prefetch-without-suspense/page.tsx (4:33) @ instant
           > 4 | export const instant: Instant = {
               |                                 ^",
                 "stack": [
                   "instant app/shells/(default)/invalid-prefetch-without-suspense/page.tsx (4:33)",
                   "Set.forEach <anonymous>",
                 ],
               },
             ],
             "description": "Next.js encountered prefetch() outside of Suspense.",
             "environmentLabel": "Server",
             "label": "Instant",
             "source": "app/shells/(default)/invalid-prefetch-without-suspense/page.tsx (23:22) @ PrefetchContent
           > 23 |   await prefetchStage()
                |                      ^",
             "stack": [
               "PrefetchContent app/shells/(default)/invalid-prefetch-without-suspense/page.tsx (23:22)",
               "Page app/shells/(default)/invalid-prefetch-without-suspense/page.tsx (17:7)",
             ],
           }
          `)
      } else {
        const result = await prerender(
          '/shells/(default)/invalid-prefetch-without-suspense'
        )
        expect(extractBuildValidationError(result.cliOutput))
          .toMatchInlineSnapshot(`
           "Error: Route "/shells/invalid-prefetch-without-suspense": Next.js encountered \`prefetch()\` during prerendering or a navigation.

           \`prefetch()\` called outside of \`<Suspense>\` may prevent the navigation from being instant, leading to a slower user experience.

           Ways to fix this:
             - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the component that calls \`prefetch()\`
             - [block] Set \`export const instant = false\` to allow a blocking route

           Learn more: https://nextjs.org/docs/messages/instant-navigation-stage
               at main (<anonymous>)
               at body (<anonymous>)
               at html (<anonymous>)
           Build-time instant validation failed for route "/shells/invalid-prefetch-without-suspense".
           To get a more detailed stack trace and pinpoint the issue, try one of the following:
             - Start the app in development mode by running \`next dev\`, then open "/shells/invalid-prefetch-without-suspense" in your browser to investigate the error.
             - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
           Stopping prerender due to instant validation errors."
          `)
        expect(result.exitCode).toBe(1)
      }
    })

    it('valid - prefetch() with suspense in a shell', async () => {
      if (isNextDev) {
        const browser = await navigateTo('/shells/valid-prefetch-with-suspense')
        await expectNoDevValidationErrors(browser, await browser.url())
      } else {
        const result = await prerender(
          '/shells/(default)/valid-prefetch-with-suspense'
        )
        expectNoBuildValidationErrors(result)
      }
    })

    it('valid - unguarded root param', async () => {
      if (isNextDev) {
        const browser = await navigateTo(
          '/shells/with-root-param/en/valid-unguarded-root-param'
        )
        await expectNoDevValidationErrors(browser, await browser.url())
      } else {
        const result = await prerender(
          '/shells/with-root-param/[lang]/valid-unguarded-root-param'
        )
        expectNoBuildValidationErrors(result)
      }
    })

    it('valid - unguarded root param accessed via params prop', async () => {
      if (isNextDev) {
        const browser = await navigateTo(
          '/shells/with-root-param/en/valid-unguarded-root-param-via-params'
        )
        await expectNoDevValidationErrors(browser, await browser.url())
      } else {
        const result = await prerender(
          '/shells/with-root-param/[lang]/valid-unguarded-root-param-via-params'
        )
        expectNoBuildValidationErrors(result)
      }
    })
  })
}
