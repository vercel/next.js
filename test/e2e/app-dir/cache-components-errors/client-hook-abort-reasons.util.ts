import { isNextDev, nextTestSetup } from 'e2e-utils'
import { getPrerenderOutput } from './utils'

export function registerClientHookAbortReasonsTests(
  prerenderVariant: 'debug' | 'standard'
) {
  const { next, isTurbopack, isNextStart } = nextTestSetup({
    files: __dirname + '/fixtures/client-hook-abort-reasons',
    skipStart: !isNextDev,
  })

  let cliOutputLength: number

  beforeEach(async () => {
    cliOutputLength = next.cliOutput.length
  })

  afterEach(async () => {
    if (isNextStart) {
      await next.stop()
    }
  })

  const testCases: { isDebugPrerender: boolean; name: string }[] = []

  if (isNextDev) {
    testCases.push({ isDebugPrerender: false, name: 'Dev' })
  } else {
    const prerenderMode = String(prerenderVariant === 'debug')

    if (!prerenderMode || prerenderMode === 'true') {
      testCases.push({
        isDebugPrerender: true,
        name: 'Build With --debug-prerender',
      })
    }

    if (!prerenderMode || prerenderMode === 'false') {
      testCases.push({
        isDebugPrerender: false,
        name: 'Build Without --debug-prerender',
      })
    }
  }

  describe.each(testCases)('$name', ({ isDebugPrerender }) => {
    beforeAll(async () => {
      if (isNextStart) {
        const args = ['--experimental-build-mode', 'compile']

        if (isDebugPrerender) {
          args.push('--debug-prerender')
        }

        await next.build({ args })
      }
    })

    const prerender = async (pathname: string) => {
      const args = [
        '--experimental-build-mode',
        'generate',
        '--debug-build-paths',
        `app${pathname}/page.tsx`,
      ]

      if (isDebugPrerender) {
        args.push('--debug-prerender')
      }

      await next.build({ args })
    }

    const getFocusedPrerenderOutput = async (pathname: string) => {
      try {
        await prerender(pathname)
      } catch {
        // we expect the build to fail
      }

      return getPrerenderOutput(next.cliOutput.slice(cliOutputLength), {
        isMinified: !isDebugPrerender,
      })
    }

    describe('focused client hook abort reasons', () => {
      describe('normal aborting', () => {
        if (isNextDev) {
          it('should report useSearchParams after the data slot', async () => {
            const browser = await next.browser(
              '/client-hook-abort-reasons/normal/use-search-params/some-id'
            )

            await expect(browser).toDisplayCollapsedRedbox(`
             [
               {
                 "description": "Next.js encountered URL data useSearchParams() in a Client Component outside of Suspense.",
                 "environmentLabel": "Server",
                 "label": "Blocking Route",
                 "source": "app/client-hook-abort-reasons/client.tsx (27:18) @ UseSearchParams
             > 27 |   useSearchParams()
                  |                  ^",
                 "stack": [
                   "UseSearchParams app/client-hook-abort-reasons/client.tsx (27:18)",
                   "Page app/client-hook-abort-reasons/normal/use-search-params/[id]/page.tsx (8:7)",
                 ],
               },
               {
                 "description": "Next.js encountered uncached data during prerendering.",
                 "environmentLabel": "Server",
                 "label": "Blocking Route",
                 "source": "app/client-hook-abort-reasons/data.tsx (2:9) @ DataSlot
             > 2 |   await new Promise((resolve) => setTimeout(resolve, 0))
                 |         ^",
                 "stack": [
                   "DataSlot app/client-hook-abort-reasons/data.tsx (2:9)",
                   "Page app/client-hook-abort-reasons/normal/use-search-params/[id]/page.tsx (7:7)",
                 ],
               },
             ]
            `)
          })

          it('should report usePathname before the data slot', async () => {
            const browser = await next.browser(
              '/client-hook-abort-reasons/normal/use-pathname/some-id'
            )

            await expect(browser).toDisplayCollapsedRedbox(`
             [
               {
                 "description": "Next.js encountered URL data usePathname() in a Client Component outside of Suspense.",
                 "environmentLabel": "Server",
                 "label": "Blocking Route",
                 "source": "app/client-hook-abort-reasons/client.tsx (22:14) @ UsePathname
             > 22 |   usePathname()
                  |              ^",
                 "stack": [
                   "UsePathname app/client-hook-abort-reasons/client.tsx (22:14)",
                   "Page app/client-hook-abort-reasons/normal/use-pathname/[id]/page.tsx (7:7)",
                 ],
               },
               {
                 "description": "Next.js encountered uncached data during prerendering.",
                 "environmentLabel": "Server",
                 "label": "Blocking Route",
                 "source": "app/client-hook-abort-reasons/data.tsx (2:9) @ DataSlot
             > 2 |   await new Promise((resolve) => setTimeout(resolve, 0))
                 |         ^",
                 "stack": [
                   "DataSlot app/client-hook-abort-reasons/data.tsx (2:9)",
                   "Page app/client-hook-abort-reasons/normal/use-pathname/[id]/page.tsx (8:7)",
                 ],
               },
             ]
            `)
          })

          it('should report useParams after the data slot', async () => {
            const browser = await next.browser(
              '/client-hook-abort-reasons/normal/use-params/some-id'
            )

            await expect(browser).toDisplayCollapsedRedbox(`
             [
               {
                 "description": "Next.js encountered URL data useParams() in a Client Component outside of Suspense.",
                 "environmentLabel": "Server",
                 "label": "Blocking Route",
                 "source": "app/client-hook-abort-reasons/client.tsx (17:12) @ UseParams
             > 17 |   useParams()
                  |            ^",
                 "stack": [
                   "UseParams app/client-hook-abort-reasons/client.tsx (17:12)",
                   "Page app/client-hook-abort-reasons/normal/use-params/[id]/page.tsx (8:7)",
                 ],
               },
               {
                 "description": "Next.js encountered uncached data during prerendering.",
                 "environmentLabel": "Server",
                 "label": "Blocking Route",
                 "source": "app/client-hook-abort-reasons/data.tsx (2:9) @ DataSlot
             > 2 |   await new Promise((resolve) => setTimeout(resolve, 0))
                 |         ^",
                 "stack": [
                   "DataSlot app/client-hook-abort-reasons/data.tsx (2:9)",
                   "Page app/client-hook-abort-reasons/normal/use-params/[id]/page.tsx (7:7)",
                 ],
               },
             ]
            `)
          })

          it('should report useSelectedLayoutSegments before the data slot', async () => {
            const browser = await next.browser(
              '/client-hook-abort-reasons/normal/use-selected-layout-segments/some-id'
            )

            await expect(browser).toDisplayCollapsedRedbox(`
             [
               {
                 "description": "Next.js encountered URL data useSelectedLayoutSegments() in a Client Component outside of Suspense.",
                 "environmentLabel": "Server",
                 "label": "Blocking Route",
                 "source": "app/client-hook-abort-reasons/client.tsx (37:28) @ UseSelectedLayoutSegments
             > 37 |   useSelectedLayoutSegments()
                  |                            ^",
                 "stack": [
                   "UseSelectedLayoutSegments app/client-hook-abort-reasons/client.tsx (37:28)",
                   "Page app/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]/page.tsx (7:7)",
                 ],
               },
               {
                 "description": "Next.js encountered uncached data during prerendering.",
                 "environmentLabel": "Server",
                 "label": "Blocking Route",
                 "source": "app/client-hook-abort-reasons/data.tsx (2:9) @ DataSlot
             > 2 |   await new Promise((resolve) => setTimeout(resolve, 0))
                 |         ^",
                 "stack": [
                   "DataSlot app/client-hook-abort-reasons/data.tsx (2:9)",
                   "Page app/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]/page.tsx (8:7)",
                 ],
               },
             ]
            `)
          })

          it('should report useSelectedLayoutSegment after the data slot', async () => {
            const browser = await next.browser(
              '/client-hook-abort-reasons/normal/use-selected-layout-segment/some-id'
            )

            await expect(browser).toDisplayCollapsedRedbox(`
             [
               {
                 "description": "Next.js encountered URL data useSelectedLayoutSegment() in a Client Component outside of Suspense.",
                 "environmentLabel": "Server",
                 "label": "Blocking Route",
                 "source": "app/client-hook-abort-reasons/client.tsx (32:27) @ UseSelectedLayoutSegment
             > 32 |   useSelectedLayoutSegment()
                  |                           ^",
                 "stack": [
                   "UseSelectedLayoutSegment app/client-hook-abort-reasons/client.tsx (32:27)",
                   "Page app/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]/page.tsx (8:7)",
                 ],
               },
               {
                 "description": "Next.js encountered uncached data during prerendering.",
                 "environmentLabel": "Server",
                 "label": "Blocking Route",
                 "source": "app/client-hook-abort-reasons/data.tsx (2:9) @ DataSlot
             > 2 |   await new Promise((resolve) => setTimeout(resolve, 0))
                 |         ^",
                 "stack": [
                   "DataSlot app/client-hook-abort-reasons/data.tsx (2:9)",
                   "Page app/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]/page.tsx (7:7)",
                 ],
               },
             ]
            `)
          })
        } else {
          // TODO(veil): Webpack's source map loader drops `ignoreList`, so the
          // debug-prerender snapshots include Next.js internals and select the
          // internal `React.use()` frame for the codeframe instead of the user
          // hook callsite. Filter those framework frames before selecting the
          // codeframe.
          it('should capture useSearchParams after the data slot', async () => {
            const output = await getFocusedPrerenderOutput(
              '/client-hook-abort-reasons/normal/use-search-params/[id]'
            )

            if (!isTurbopack) {
              if (isDebugPrerender) {
                expect(output).toMatchInlineSnapshot(`
                 "Error: Route "/client-hook-abort-reasons/normal/use-search-params/[id]": Next.js encountered uncached or runtime data during prerendering.

                 \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

                 Ways to fix this:
                   - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                   - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                     at DataSlot (webpack:///app/client-hook-abort-reasons/data.tsx:1:23)
                     at Page (webpack:///app/client-hook-abort-reasons/normal/use-search-params/[id]/page.tsx:7:7)
                 > 1 | export async function DataSlot() {
                     |                       ^
                   2 |   await new Promise((resolve) => setTimeout(resolve, 0))
                   3 |   return <p>data slot</p>
                   4 | }
                 To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-search-params/[id]" in your browser to investigate the error.
                 Error: Route "/client-hook-abort-reasons/normal/use-search-params/[id]": Next.js encountered URL data \`useSearchParams()\` in a Client Component outside of \`<Suspense>\`.

                 This blocks prerendering because the value is only available at runtime.

                 Ways to fix this:
                   - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                     at useSearchParams (<next-dist-dir>)
                     at UseSearchParams (webpack:///app/client-hook-abort-reasons/client.tsx:27:18)
                     at Page (webpack:///app/client-hook-abort-reasons/normal/use-search-params/[id]/page.tsx:8:7)
                   54 | // Client components API
                   55 | export function useSearchParams(): ReadonlyURLSearchParams {
                 > 56 |   useDynamicSearchParams?.('useSearchParams()')
                      |                         ^
                   57 |
                   58 |   const searchParams = useContext(SearchParamsContext)
                   59 | {
                   digest: 'CLIENT_HOOK_DYNAMIC'
                 }
                 To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-search-params/[id]" in your browser to investigate the error.
                 Error occurred prerendering page "/client-hook-abort-reasons/normal/use-search-params/[id]". Read more: https://nextjs.org/docs/messages/prerender-error

                 > Export encountered errors on 1 path:
                 	/client-hook-abort-reasons/normal/use-search-params/[id]/page: /client-hook-abort-reasons/normal/use-search-params/[id]"
                `)
              } else {
                expect(output).toMatchInlineSnapshot(`
                 "Error: Route "/client-hook-abort-reasons/normal/use-search-params/[id]": Next.js encountered URL data \`useSearchParams()\` in a Client Component outside of \`<Suspense>\`.

                 This blocks prerendering because the value is only available at runtime.

                 Ways to fix this:
                   - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                     at a (<next-dist-dir>)
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at z (<next-dist-dir>)
                     at a (<next-dist-dir>)
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at z (<next-dist-dir>)
                     at body (<anonymous>)
                     at html (<anonymous>) {
                   digest: 'CLIENT_HOOK_DYNAMIC'
                 }
                 To get a more detailed stack trace and pinpoint the issue, try one of the following:
                   - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-search-params/[id]" in your browser to investigate the error.
                   - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
                 Error: Route "/client-hook-abort-reasons/normal/use-search-params/[id]": Next.js encountered uncached or runtime data during prerendering.

                 \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

                 Ways to fix this:
                   - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                   - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                     at a (<next-dist-dir>)
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at z (<next-dist-dir>)
                     at a (<next-dist-dir>)
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at body (<anonymous>)
                     at html (<anonymous>)
                 To get a more detailed stack trace and pinpoint the issue, try one of the following:
                   - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-search-params/[id]" in your browser to investigate the error.
                   - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
                 Error occurred prerendering page "/client-hook-abort-reasons/normal/use-search-params/[id]". Read more: https://nextjs.org/docs/messages/prerender-error
                 Export encountered an error on /client-hook-abort-reasons/normal/use-search-params/[id]/page: /client-hook-abort-reasons/normal/use-search-params/[id], exiting the build."
                `)
              }
              return
            }

            if (isDebugPrerender) {
              expect(output).toMatchInlineSnapshot(`
               "Error: Route "/client-hook-abort-reasons/normal/use-search-params/[id]": Next.js encountered uncached or runtime data during prerendering.

               \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

               Ways to fix this:
                 - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                 - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                   at DataSlot (app/client-hook-abort-reasons/data.tsx:1:23)
                   at Page (app/client-hook-abort-reasons/normal/use-search-params/[id]/page.tsx:7:7)
               > 1 | export async function DataSlot() {
                   |                       ^
                 2 |   await new Promise((resolve) => setTimeout(resolve, 0))
                 3 |   return <p>data slot</p>
                 4 | }
               To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-search-params/[id]" in your browser to investigate the error.
               Error: Route "/client-hook-abort-reasons/normal/use-search-params/[id]": Next.js encountered URL data \`useSearchParams()\` in a Client Component outside of \`<Suspense>\`.

               This blocks prerendering because the value is only available at runtime.

               Ways to fix this:
                 - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                   at UseSearchParams (app/client-hook-abort-reasons/client.tsx:27:18)
                   at Page (app/client-hook-abort-reasons/normal/use-search-params/[id]/page.tsx:8:7)
                 25 |
                 26 | export function UseSearchParams() {
               > 27 |   useSearchParams()
                    |                  ^
                 28 |   return <p>hook slot: useSearchParams</p>
                 29 | }
                 30 | {
                 digest: 'CLIENT_HOOK_DYNAMIC'
               }
               To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-search-params/[id]" in your browser to investigate the error.
               Error occurred prerendering page "/client-hook-abort-reasons/normal/use-search-params/[id]". Read more: https://nextjs.org/docs/messages/prerender-error

               > Export encountered errors on 1 path:
               	/client-hook-abort-reasons/normal/use-search-params/[id]/page: /client-hook-abort-reasons/normal/use-search-params/[id]"
              `)
            } else {
              expect(output).toMatchInlineSnapshot(`
               "Error: Route "/client-hook-abort-reasons/normal/use-search-params/[id]": Next.js encountered URL data \`useSearchParams()\` in a Client Component outside of \`<Suspense>\`.

               This blocks prerendering because the value is only available at runtime.

               Ways to fix this:
                 - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                   at <unknown> (app/client-hook-abort-reasons/client.tsx:27:18)
                   at body (<anonymous>)
                   at html (<anonymous>)
                 25 |
                 26 | export function UseSearchParams() {
               > 27 |   useSearchParams()
                    |                  ^
                 28 |   return <p>hook slot: useSearchParams</p>
                 29 | }
                 30 | {
                 digest: 'CLIENT_HOOK_DYNAMIC'
               }
               To get a more detailed stack trace and pinpoint the issue, try one of the following:
                 - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-search-params/[id]" in your browser to investigate the error.
                 - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
               Error: Route "/client-hook-abort-reasons/normal/use-search-params/[id]": Next.js encountered uncached or runtime data during prerendering.

               \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

               Ways to fix this:
                 - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                 - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                   at body (<anonymous>)
                   at html (<anonymous>)
               To get a more detailed stack trace and pinpoint the issue, try one of the following:
                 - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-search-params/[id]" in your browser to investigate the error.
                 - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
               Error occurred prerendering page "/client-hook-abort-reasons/normal/use-search-params/[id]". Read more: https://nextjs.org/docs/messages/prerender-error
               Export encountered an error on /client-hook-abort-reasons/normal/use-search-params/[id]/page: /client-hook-abort-reasons/normal/use-search-params/[id], exiting the build."
              `)
            }
          })

          it('should capture usePathname before the data slot', async () => {
            const output = await getFocusedPrerenderOutput(
              '/client-hook-abort-reasons/normal/use-pathname/[id]'
            )

            if (!isTurbopack) {
              if (isDebugPrerender) {
                expect(output).toMatchInlineSnapshot(`
                 "Error: Route "/client-hook-abort-reasons/normal/use-pathname/[id]": Next.js encountered uncached or runtime data during prerendering.

                 \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

                 Ways to fix this:
                   - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                   - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                     at DataSlot (webpack:///app/client-hook-abort-reasons/data.tsx:1:23)
                     at Page (webpack:///app/client-hook-abort-reasons/normal/use-pathname/[id]/page.tsx:8:7)
                 > 1 | export async function DataSlot() {
                     |                       ^
                   2 |   await new Promise((resolve) => setTimeout(resolve, 0))
                   3 |   return <p>data slot</p>
                   4 | }
                 To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-pathname/[id]" in your browser to investigate the error.
                 Error: Route "/client-hook-abort-reasons/normal/use-pathname/[id]": Next.js encountered URL data \`usePathname()\` in a Client Component outside of \`<Suspense>\`.

                 This blocks prerendering because the value is only available at runtime.

                 Ways to fix this:
                   - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                     at usePathname (<next-dist-dir>)
                     at UsePathname (webpack:///app/client-hook-abort-reasons/client.tsx:22:14)
                     at Page (webpack:///app/client-hook-abort-reasons/normal/use-pathname/[id]/page.tsx:7:7)
                   111 | // Client components API
                   112 | export function usePathname(): string {
                 > 113 |   useDynamicRouteParams?.('usePathname()')
                       |                        ^
                   114 |
                   115 |   // In the case where this is \`null\`, the compat types added in \`next-env.d.ts\`
                   116 |   // will add a new overload that changes the return type to include \`null\`. {
                   digest: 'CLIENT_HOOK_DYNAMIC'
                 }
                 To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-pathname/[id]" in your browser to investigate the error.
                 Error occurred prerendering page "/client-hook-abort-reasons/normal/use-pathname/[id]". Read more: https://nextjs.org/docs/messages/prerender-error

                 > Export encountered errors on 1 path:
                 	/client-hook-abort-reasons/normal/use-pathname/[id]/page: /client-hook-abort-reasons/normal/use-pathname/[id]"
                `)
              } else {
                expect(output).toMatchInlineSnapshot(`
                 "Error: Route "/client-hook-abort-reasons/normal/use-pathname/[id]": Next.js encountered URL data \`usePathname()\` in a Client Component outside of \`<Suspense>\`.

                 This blocks prerendering because the value is only available at runtime.

                 Ways to fix this:
                   - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                     at a (<next-dist-dir>)
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at z (<next-dist-dir>)
                     at a (<next-dist-dir>)
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at z (<next-dist-dir>)
                     at body (<anonymous>)
                     at html (<anonymous>) {
                   digest: 'CLIENT_HOOK_DYNAMIC'
                 }
                 To get a more detailed stack trace and pinpoint the issue, try one of the following:
                   - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-pathname/[id]" in your browser to investigate the error.
                   - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
                 Error: Route "/client-hook-abort-reasons/normal/use-pathname/[id]": Next.js encountered uncached or runtime data during prerendering.

                 \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

                 Ways to fix this:
                   - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                   - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                     at a (<next-dist-dir>)
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at z (<next-dist-dir>)
                     at a (<next-dist-dir>)
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at body (<anonymous>)
                     at html (<anonymous>)
                 To get a more detailed stack trace and pinpoint the issue, try one of the following:
                   - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-pathname/[id]" in your browser to investigate the error.
                   - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
                 Error occurred prerendering page "/client-hook-abort-reasons/normal/use-pathname/[id]". Read more: https://nextjs.org/docs/messages/prerender-error
                 Export encountered an error on /client-hook-abort-reasons/normal/use-pathname/[id]/page: /client-hook-abort-reasons/normal/use-pathname/[id], exiting the build."
                `)
              }
              return
            }

            if (isDebugPrerender) {
              expect(output).toMatchInlineSnapshot(`
               "Error: Route "/client-hook-abort-reasons/normal/use-pathname/[id]": Next.js encountered uncached or runtime data during prerendering.

               \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

               Ways to fix this:
                 - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                 - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                   at DataSlot (app/client-hook-abort-reasons/data.tsx:1:23)
                   at Page (app/client-hook-abort-reasons/normal/use-pathname/[id]/page.tsx:8:7)
               > 1 | export async function DataSlot() {
                   |                       ^
                 2 |   await new Promise((resolve) => setTimeout(resolve, 0))
                 3 |   return <p>data slot</p>
                 4 | }
               To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-pathname/[id]" in your browser to investigate the error.
               Error: Route "/client-hook-abort-reasons/normal/use-pathname/[id]": Next.js encountered URL data \`usePathname()\` in a Client Component outside of \`<Suspense>\`.

               This blocks prerendering because the value is only available at runtime.

               Ways to fix this:
                 - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                   at UsePathname (app/client-hook-abort-reasons/client.tsx:22:14)
                   at Page (app/client-hook-abort-reasons/normal/use-pathname/[id]/page.tsx:7:7)
                 20 |
                 21 | export function UsePathname() {
               > 22 |   usePathname()
                    |              ^
                 23 |   return <p>hook slot: usePathname</p>
                 24 | }
                 25 | {
                 digest: 'CLIENT_HOOK_DYNAMIC'
               }
               To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-pathname/[id]" in your browser to investigate the error.
               Error occurred prerendering page "/client-hook-abort-reasons/normal/use-pathname/[id]". Read more: https://nextjs.org/docs/messages/prerender-error

               > Export encountered errors on 1 path:
               	/client-hook-abort-reasons/normal/use-pathname/[id]/page: /client-hook-abort-reasons/normal/use-pathname/[id]"
              `)
            } else {
              expect(output).toMatchInlineSnapshot(`
               "Error: Route "/client-hook-abort-reasons/normal/use-pathname/[id]": Next.js encountered URL data \`usePathname()\` in a Client Component outside of \`<Suspense>\`.

               This blocks prerendering because the value is only available at runtime.

               Ways to fix this:
                 - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                   at <unknown> (app/client-hook-abort-reasons/client.tsx:22:14)
                   at body (<anonymous>)
                   at html (<anonymous>)
                 20 |
                 21 | export function UsePathname() {
               > 22 |   usePathname()
                    |              ^
                 23 |   return <p>hook slot: usePathname</p>
                 24 | }
                 25 | {
                 digest: 'CLIENT_HOOK_DYNAMIC'
               }
               To get a more detailed stack trace and pinpoint the issue, try one of the following:
                 - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-pathname/[id]" in your browser to investigate the error.
                 - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
               Error: Route "/client-hook-abort-reasons/normal/use-pathname/[id]": Next.js encountered uncached or runtime data during prerendering.

               \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

               Ways to fix this:
                 - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                 - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                   at body (<anonymous>)
                   at html (<anonymous>)
               To get a more detailed stack trace and pinpoint the issue, try one of the following:
                 - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-pathname/[id]" in your browser to investigate the error.
                 - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
               Error occurred prerendering page "/client-hook-abort-reasons/normal/use-pathname/[id]". Read more: https://nextjs.org/docs/messages/prerender-error
               Export encountered an error on /client-hook-abort-reasons/normal/use-pathname/[id]/page: /client-hook-abort-reasons/normal/use-pathname/[id], exiting the build."
              `)
            }
          })

          it('should capture useParams after the data slot', async () => {
            const output = await getFocusedPrerenderOutput(
              '/client-hook-abort-reasons/normal/use-params/[id]'
            )

            if (!isTurbopack) {
              if (isDebugPrerender) {
                expect(output).toMatchInlineSnapshot(`
                 "Error: Route "/client-hook-abort-reasons/normal/use-params/[id]": Next.js encountered uncached or runtime data during prerendering.

                 \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

                 Ways to fix this:
                   - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                   - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                     at DataSlot (webpack:///app/client-hook-abort-reasons/data.tsx:1:23)
                     at Page (webpack:///app/client-hook-abort-reasons/normal/use-params/[id]/page.tsx:7:7)
                 > 1 | export async function DataSlot() {
                     |                       ^
                   2 |   await new Promise((resolve) => setTimeout(resolve, 0))
                   3 |   return <p>data slot</p>
                   4 | }
                 To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-params/[id]" in your browser to investigate the error.
                 Error: Route "/client-hook-abort-reasons/normal/use-params/[id]": Next.js encountered URL data \`useParams()\` in a Client Component outside of \`<Suspense>\`.

                 This blocks prerendering because the value is only available at runtime.

                 Ways to fix this:
                   - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                     at useParams (<next-dist-dir>)
                     at UseParams (webpack:///app/client-hook-abort-reasons/client.tsx:17:12)
                     at Page (webpack:///app/client-hook-abort-reasons/normal/use-params/[id]/page.tsx:8:7)
                   215 | // Client components API
                   216 | export function useParams<T extends Params = Params>(): T {
                 > 217 |   useDynamicRouteParams?.('useParams()')
                       |                        ^
                   218 |
                   219 |   const params = useContext(PathParamsContext) as T
                   220 | {
                   digest: 'CLIENT_HOOK_DYNAMIC'
                 }
                 To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-params/[id]" in your browser to investigate the error.
                 Error occurred prerendering page "/client-hook-abort-reasons/normal/use-params/[id]". Read more: https://nextjs.org/docs/messages/prerender-error

                 > Export encountered errors on 1 path:
                 	/client-hook-abort-reasons/normal/use-params/[id]/page: /client-hook-abort-reasons/normal/use-params/[id]"
                `)
              } else {
                expect(output).toMatchInlineSnapshot(`
                 "Error: Route "/client-hook-abort-reasons/normal/use-params/[id]": Next.js encountered URL data \`useParams()\` in a Client Component outside of \`<Suspense>\`.

                 This blocks prerendering because the value is only available at runtime.

                 Ways to fix this:
                   - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                     at a (<next-dist-dir>)
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at z (<next-dist-dir>)
                     at a (<next-dist-dir>)
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at z (<next-dist-dir>)
                     at body (<anonymous>)
                     at html (<anonymous>) {
                   digest: 'CLIENT_HOOK_DYNAMIC'
                 }
                 To get a more detailed stack trace and pinpoint the issue, try one of the following:
                   - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-params/[id]" in your browser to investigate the error.
                   - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
                 Error: Route "/client-hook-abort-reasons/normal/use-params/[id]": Next.js encountered uncached or runtime data during prerendering.

                 \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

                 Ways to fix this:
                   - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                   - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                     at a (<next-dist-dir>)
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at z (<next-dist-dir>)
                     at a (<next-dist-dir>)
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at body (<anonymous>)
                     at html (<anonymous>)
                 To get a more detailed stack trace and pinpoint the issue, try one of the following:
                   - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-params/[id]" in your browser to investigate the error.
                   - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
                 Error occurred prerendering page "/client-hook-abort-reasons/normal/use-params/[id]". Read more: https://nextjs.org/docs/messages/prerender-error
                 Export encountered an error on /client-hook-abort-reasons/normal/use-params/[id]/page: /client-hook-abort-reasons/normal/use-params/[id], exiting the build."
                `)
              }
              return
            }

            if (isDebugPrerender) {
              expect(output).toMatchInlineSnapshot(`
               "Error: Route "/client-hook-abort-reasons/normal/use-params/[id]": Next.js encountered uncached or runtime data during prerendering.

               \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

               Ways to fix this:
                 - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                 - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                   at DataSlot (app/client-hook-abort-reasons/data.tsx:1:23)
                   at Page (app/client-hook-abort-reasons/normal/use-params/[id]/page.tsx:7:7)
               > 1 | export async function DataSlot() {
                   |                       ^
                 2 |   await new Promise((resolve) => setTimeout(resolve, 0))
                 3 |   return <p>data slot</p>
                 4 | }
               To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-params/[id]" in your browser to investigate the error.
               Error: Route "/client-hook-abort-reasons/normal/use-params/[id]": Next.js encountered URL data \`useParams()\` in a Client Component outside of \`<Suspense>\`.

               This blocks prerendering because the value is only available at runtime.

               Ways to fix this:
                 - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                   at UseParams (app/client-hook-abort-reasons/client.tsx:17:12)
                   at Page (app/client-hook-abort-reasons/normal/use-params/[id]/page.tsx:8:7)
                 15 |
                 16 | export function UseParams() {
               > 17 |   useParams()
                    |            ^
                 18 |   return <p>hook slot: useParams</p>
                 19 | }
                 20 | {
                 digest: 'CLIENT_HOOK_DYNAMIC'
               }
               To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-params/[id]" in your browser to investigate the error.
               Error occurred prerendering page "/client-hook-abort-reasons/normal/use-params/[id]". Read more: https://nextjs.org/docs/messages/prerender-error

               > Export encountered errors on 1 path:
               	/client-hook-abort-reasons/normal/use-params/[id]/page: /client-hook-abort-reasons/normal/use-params/[id]"
              `)
            } else {
              expect(output).toMatchInlineSnapshot(`
               "Error: Route "/client-hook-abort-reasons/normal/use-params/[id]": Next.js encountered URL data \`useParams()\` in a Client Component outside of \`<Suspense>\`.

               This blocks prerendering because the value is only available at runtime.

               Ways to fix this:
                 - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                   at <unknown> (app/client-hook-abort-reasons/client.tsx:17:12)
                   at body (<anonymous>)
                   at html (<anonymous>)
                 15 |
                 16 | export function UseParams() {
               > 17 |   useParams()
                    |            ^
                 18 |   return <p>hook slot: useParams</p>
                 19 | }
                 20 | {
                 digest: 'CLIENT_HOOK_DYNAMIC'
               }
               To get a more detailed stack trace and pinpoint the issue, try one of the following:
                 - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-params/[id]" in your browser to investigate the error.
                 - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
               Error: Route "/client-hook-abort-reasons/normal/use-params/[id]": Next.js encountered uncached or runtime data during prerendering.

               \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

               Ways to fix this:
                 - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                 - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                   at body (<anonymous>)
                   at html (<anonymous>)
               To get a more detailed stack trace and pinpoint the issue, try one of the following:
                 - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-params/[id]" in your browser to investigate the error.
                 - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
               Error occurred prerendering page "/client-hook-abort-reasons/normal/use-params/[id]". Read more: https://nextjs.org/docs/messages/prerender-error
               Export encountered an error on /client-hook-abort-reasons/normal/use-params/[id]/page: /client-hook-abort-reasons/normal/use-params/[id], exiting the build."
              `)
            }
          })

          it('should capture useSelectedLayoutSegments before the data slot', async () => {
            const output = await getFocusedPrerenderOutput(
              '/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]'
            )

            if (!isTurbopack) {
              if (isDebugPrerender) {
                expect(output).toMatchInlineSnapshot(`
                 "Error: Route "/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]": Next.js encountered uncached or runtime data during prerendering.

                 \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

                 Ways to fix this:
                   - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                   - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                     at DataSlot (webpack:///app/client-hook-abort-reasons/data.tsx:1:23)
                     at Page (webpack:///app/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]/page.tsx:8:7)
                 > 1 | export async function DataSlot() {
                     |                       ^
                   2 |   await new Promise((resolve) => setTimeout(resolve, 0))
                   3 |   return <p>data slot</p>
                   4 | }
                 To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]" in your browser to investigate the error.
                 Error: Route "/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]": Next.js encountered URL data \`useSelectedLayoutSegments()\` in a Client Component outside of \`<Suspense>\`.

                 This blocks prerendering because the value is only available at runtime.

                 Ways to fix this:
                   - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                     at useSelectedLayoutSegments (<next-dist-dir>)
                     at UseSelectedLayoutSegments (webpack:///app/client-hook-abort-reasons/client.tsx:37:28)
                     at Page (webpack:///app/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]/page.tsx:7:7)
                   269 |   parallelRouteKey: string = 'children'
                   270 | ): string[] {
                 > 271 |   useDynamicRouteParams?.('useSelectedLayoutSegments()')
                       |                        ^
                   272 |
                   273 |   const context = useContext(LayoutRouterContext)
                   274 |   // @ts-expect-error This only happens in \`pages\`. Type is overwritten in navigation.d.ts {
                   digest: 'CLIENT_HOOK_DYNAMIC'
                 }
                 To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]" in your browser to investigate the error.
                 Error occurred prerendering page "/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]". Read more: https://nextjs.org/docs/messages/prerender-error

                 > Export encountered errors on 1 path:
                 	/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]/page: /client-hook-abort-reasons/normal/use-selected-layout-segments/[id]"
                `)
              } else {
                expect(output).toMatchInlineSnapshot(`
                 "Error: Route "/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]": Next.js encountered URL data \`useSelectedLayoutSegments()\` in a Client Component outside of \`<Suspense>\`.

                 This blocks prerendering because the value is only available at runtime.

                 Ways to fix this:
                   - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                     at a (<next-dist-dir>)
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at z (<next-dist-dir>)
                     at a (<next-dist-dir>)
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at z (<next-dist-dir>)
                     at body (<anonymous>)
                     at html (<anonymous>) {
                   digest: 'CLIENT_HOOK_DYNAMIC'
                 }
                 To get a more detailed stack trace and pinpoint the issue, try one of the following:
                   - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]" in your browser to investigate the error.
                   - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
                 Error: Route "/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]": Next.js encountered uncached or runtime data during prerendering.

                 \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

                 Ways to fix this:
                   - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                   - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                     at a (<next-dist-dir>)
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at z (<next-dist-dir>)
                     at a (<next-dist-dir>)
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at body (<anonymous>)
                     at html (<anonymous>)
                 To get a more detailed stack trace and pinpoint the issue, try one of the following:
                   - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]" in your browser to investigate the error.
                   - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
                 Error occurred prerendering page "/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]". Read more: https://nextjs.org/docs/messages/prerender-error
                 Export encountered an error on /client-hook-abort-reasons/normal/use-selected-layout-segments/[id]/page: /client-hook-abort-reasons/normal/use-selected-layout-segments/[id], exiting the build."
                `)
              }
              return
            }

            if (isDebugPrerender) {
              expect(output).toMatchInlineSnapshot(`
               "Error: Route "/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]": Next.js encountered uncached or runtime data during prerendering.

               \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

               Ways to fix this:
                 - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                 - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                   at DataSlot (app/client-hook-abort-reasons/data.tsx:1:23)
                   at Page (app/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]/page.tsx:8:7)
               > 1 | export async function DataSlot() {
                   |                       ^
                 2 |   await new Promise((resolve) => setTimeout(resolve, 0))
                 3 |   return <p>data slot</p>
                 4 | }
               To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]" in your browser to investigate the error.
               Error: Route "/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]": Next.js encountered URL data \`useSelectedLayoutSegments()\` in a Client Component outside of \`<Suspense>\`.

               This blocks prerendering because the value is only available at runtime.

               Ways to fix this:
                 - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                   at UseSelectedLayoutSegments (app/client-hook-abort-reasons/client.tsx:37:28)
                   at Page (app/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]/page.tsx:7:7)
                 35 |
                 36 | export function UseSelectedLayoutSegments() {
               > 37 |   useSelectedLayoutSegments()
                    |                            ^
                 38 |   return <p>hook slot: useSelectedLayoutSegments</p>
                 39 | }
                 40 | {
                 digest: 'CLIENT_HOOK_DYNAMIC'
               }
               To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]" in your browser to investigate the error.
               Error occurred prerendering page "/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]". Read more: https://nextjs.org/docs/messages/prerender-error

               > Export encountered errors on 1 path:
               	/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]/page: /client-hook-abort-reasons/normal/use-selected-layout-segments/[id]"
              `)
            } else {
              expect(output).toMatchInlineSnapshot(`
               "Error: Route "/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]": Next.js encountered URL data \`useSelectedLayoutSegments()\` in a Client Component outside of \`<Suspense>\`.

               This blocks prerendering because the value is only available at runtime.

               Ways to fix this:
                 - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                   at <unknown> (app/client-hook-abort-reasons/client.tsx:37:28)
                   at body (<anonymous>)
                   at html (<anonymous>)
                 35 |
                 36 | export function UseSelectedLayoutSegments() {
               > 37 |   useSelectedLayoutSegments()
                    |                            ^
                 38 |   return <p>hook slot: useSelectedLayoutSegments</p>
                 39 | }
                 40 | {
                 digest: 'CLIENT_HOOK_DYNAMIC'
               }
               To get a more detailed stack trace and pinpoint the issue, try one of the following:
                 - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]" in your browser to investigate the error.
                 - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
               Error: Route "/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]": Next.js encountered uncached or runtime data during prerendering.

               \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

               Ways to fix this:
                 - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                 - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                   at body (<anonymous>)
                   at html (<anonymous>)
               To get a more detailed stack trace and pinpoint the issue, try one of the following:
                 - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]" in your browser to investigate the error.
                 - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
               Error occurred prerendering page "/client-hook-abort-reasons/normal/use-selected-layout-segments/[id]". Read more: https://nextjs.org/docs/messages/prerender-error
               Export encountered an error on /client-hook-abort-reasons/normal/use-selected-layout-segments/[id]/page: /client-hook-abort-reasons/normal/use-selected-layout-segments/[id], exiting the build."
              `)
            }
          })

          it('should capture useSelectedLayoutSegment after the data slot', async () => {
            const output = await getFocusedPrerenderOutput(
              '/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]'
            )

            if (!isTurbopack) {
              if (isDebugPrerender) {
                expect(output).toMatchInlineSnapshot(`
                 "Error: Route "/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]": Next.js encountered uncached or runtime data during prerendering.

                 \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

                 Ways to fix this:
                   - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                   - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                     at DataSlot (webpack:///app/client-hook-abort-reasons/data.tsx:1:23)
                     at Page (webpack:///app/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]/page.tsx:7:7)
                 > 1 | export async function DataSlot() {
                     |                       ^
                   2 |   await new Promise((resolve) => setTimeout(resolve, 0))
                   3 |   return <p>data slot</p>
                   4 | }
                 To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]" in your browser to investigate the error.
                 Error: Route "/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]": Next.js encountered URL data \`useSelectedLayoutSegment()\` in a Client Component outside of \`<Suspense>\`.

                 This blocks prerendering because the value is only available at runtime.

                 Ways to fix this:
                   - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                     at useSelectedLayoutSegment (<next-dist-dir>)
                     at UseSelectedLayoutSegment (webpack:///app/client-hook-abort-reasons/client.tsx:32:27)
                     at Page (webpack:///app/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]/page.tsx:8:7)
                   324 |   parallelRouteKey: string = 'children'
                   325 | ): string | null {
                 > 326 |   useDynamicRouteParams?.('useSelectedLayoutSegment()')
                       |                        ^
                   327 |   const navigationPromises = useContext(NavigationPromisesContext)
                   328 |   const selectedLayoutSegments = useSelectedLayoutSegments(parallelRouteKey)
                   329 | {
                   digest: 'CLIENT_HOOK_DYNAMIC'
                 }
                 To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]" in your browser to investigate the error.
                 Error occurred prerendering page "/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]". Read more: https://nextjs.org/docs/messages/prerender-error

                 > Export encountered errors on 1 path:
                 	/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]/page: /client-hook-abort-reasons/normal/use-selected-layout-segment/[id]"
                `)
              } else {
                expect(output).toMatchInlineSnapshot(`
                 "Error: Route "/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]": Next.js encountered URL data \`useSelectedLayoutSegment()\` in a Client Component outside of \`<Suspense>\`.

                 This blocks prerendering because the value is only available at runtime.

                 Ways to fix this:
                   - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                     at a (<next-dist-dir>)
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at z (<next-dist-dir>)
                     at a (<next-dist-dir>)
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at z (<next-dist-dir>)
                     at body (<anonymous>)
                     at html (<anonymous>) {
                   digest: 'CLIENT_HOOK_DYNAMIC'
                 }
                 To get a more detailed stack trace and pinpoint the issue, try one of the following:
                   - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]" in your browser to investigate the error.
                   - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
                 Error: Route "/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]": Next.js encountered uncached or runtime data during prerendering.

                 \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

                 Ways to fix this:
                   - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                   - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                     at a (<next-dist-dir>)
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at z (<next-dist-dir>)
                     at a (<next-dist-dir>)
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at body (<anonymous>)
                     at html (<anonymous>)
                 To get a more detailed stack trace and pinpoint the issue, try one of the following:
                   - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]" in your browser to investigate the error.
                   - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
                 Error occurred prerendering page "/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]". Read more: https://nextjs.org/docs/messages/prerender-error
                 Export encountered an error on /client-hook-abort-reasons/normal/use-selected-layout-segment/[id]/page: /client-hook-abort-reasons/normal/use-selected-layout-segment/[id], exiting the build."
                `)
              }
              return
            }

            if (isDebugPrerender) {
              expect(output).toMatchInlineSnapshot(`
               "Error: Route "/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]": Next.js encountered uncached or runtime data during prerendering.

               \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

               Ways to fix this:
                 - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                 - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                   at DataSlot (app/client-hook-abort-reasons/data.tsx:1:23)
                   at Page (app/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]/page.tsx:7:7)
               > 1 | export async function DataSlot() {
                   |                       ^
                 2 |   await new Promise((resolve) => setTimeout(resolve, 0))
                 3 |   return <p>data slot</p>
                 4 | }
               To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]" in your browser to investigate the error.
               Error: Route "/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]": Next.js encountered URL data \`useSelectedLayoutSegment()\` in a Client Component outside of \`<Suspense>\`.

               This blocks prerendering because the value is only available at runtime.

               Ways to fix this:
                 - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                   at UseSelectedLayoutSegment (app/client-hook-abort-reasons/client.tsx:32:27)
                   at Page (app/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]/page.tsx:8:7)
                 30 |
                 31 | export function UseSelectedLayoutSegment() {
               > 32 |   useSelectedLayoutSegment()
                    |                           ^
                 33 |   return <p>hook slot: useSelectedLayoutSegment</p>
                 34 | }
                 35 | {
                 digest: 'CLIENT_HOOK_DYNAMIC'
               }
               To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]" in your browser to investigate the error.
               Error occurred prerendering page "/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]". Read more: https://nextjs.org/docs/messages/prerender-error

               > Export encountered errors on 1 path:
               	/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]/page: /client-hook-abort-reasons/normal/use-selected-layout-segment/[id]"
              `)
            } else {
              expect(output).toMatchInlineSnapshot(`
               "Error: Route "/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]": Next.js encountered URL data \`useSelectedLayoutSegment()\` in a Client Component outside of \`<Suspense>\`.

               This blocks prerendering because the value is only available at runtime.

               Ways to fix this:
                 - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                   at <unknown> (app/client-hook-abort-reasons/client.tsx:32:27)
                   at body (<anonymous>)
                   at html (<anonymous>)
                 30 |
                 31 | export function UseSelectedLayoutSegment() {
               > 32 |   useSelectedLayoutSegment()
                    |                           ^
                 33 |   return <p>hook slot: useSelectedLayoutSegment</p>
                 34 | }
                 35 | {
                 digest: 'CLIENT_HOOK_DYNAMIC'
               }
               To get a more detailed stack trace and pinpoint the issue, try one of the following:
                 - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]" in your browser to investigate the error.
                 - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
               Error: Route "/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]": Next.js encountered uncached or runtime data during prerendering.

               \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

               Ways to fix this:
                 - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                 - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                   at body (<anonymous>)
                   at html (<anonymous>)
               To get a more detailed stack trace and pinpoint the issue, try one of the following:
                 - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]" in your browser to investigate the error.
                 - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
               Error occurred prerendering page "/client-hook-abort-reasons/normal/use-selected-layout-segment/[id]". Read more: https://nextjs.org/docs/messages/prerender-error
               Export encountered an error on /client-hook-abort-reasons/normal/use-selected-layout-segment/[id]/page: /client-hook-abort-reasons/normal/use-selected-layout-segment/[id], exiting the build."
              `)
            }
          })
        }
      })

      describe('sync IO aborting', () => {
        if (isNextDev) {
          it('should report sync IO before useSearchParams and data', async () => {
            const browser = await next.browser(
              '/client-hook-abort-reasons/sync-io/use-search-params/some-id'
            )

            // Ideally we'd show everything, but sync IO prevents us from
            // reasoning about later parts of the prerender too much. In the
            // future, if we get clever and figure it out, we'll have to change
            // the snapshots.
            await expect(browser).toDisplayCollapsedRedbox(`
             {
               "description": "Next.js encountered the unstable value Date.now() in a Client Component.",
               "environmentLabel": "Server",
               "label": "Blocking Route",
               "source": "app/client-hook-abort-reasons/client.tsx (12:8) @ SyncIO
             > 12 |   Date.now()
                  |        ^",
               "stack": [
                 "SyncIO app/client-hook-abort-reasons/client.tsx (12:8)",
                 "Page app/client-hook-abort-reasons/sync-io/use-search-params/[id]/page.tsx (7:7)",
               ],
             }
            `)
          })

          it('should report sync IO before data and usePathname', async () => {
            const browser = await next.browser(
              '/client-hook-abort-reasons/sync-io/use-pathname/some-id'
            )

            // Ideally we'd show everything, but sync IO prevents us from
            // reasoning about later parts of the prerender too much. In the
            // future, if we get clever and figure it out, we'll have to change
            // the snapshots.
            await expect(browser).toDisplayCollapsedRedbox(`
             {
               "description": "Next.js encountered the unstable value Date.now() in a Client Component.",
               "environmentLabel": "Server",
               "label": "Blocking Route",
               "source": "app/client-hook-abort-reasons/client.tsx (12:8) @ SyncIO
             > 12 |   Date.now()
                  |        ^",
               "stack": [
                 "SyncIO app/client-hook-abort-reasons/client.tsx (12:8)",
                 "Page app/client-hook-abort-reasons/sync-io/use-pathname/[id]/page.tsx (7:7)",
               ],
             }
            `)
          })

          it('should report useParams before sync IO and data', async () => {
            const browser = await next.browser(
              '/client-hook-abort-reasons/sync-io/use-params/some-id'
            )

            // Ideally we'd show everything, but sync IO prevents us from
            // reasoning about later parts of the prerender too much. In the
            // future, if we get clever and figure it out, we'll have to change
            // the snapshots.
            await expect(browser).toDisplayCollapsedRedbox(`
             [
               {
                 "description": "Next.js encountered the unstable value Date.now() in a Client Component.",
                 "environmentLabel": "Server",
                 "label": "Blocking Route",
                 "source": "app/client-hook-abort-reasons/client.tsx (12:8) @ SyncIO
             > 12 |   Date.now()
                  |        ^",
                 "stack": [
                   "SyncIO app/client-hook-abort-reasons/client.tsx (12:8)",
                   "Page app/client-hook-abort-reasons/sync-io/use-params/[id]/page.tsx (8:7)",
                 ],
               },
               {
                 "description": "Next.js encountered URL data useParams() in a Client Component outside of Suspense.",
                 "environmentLabel": "Server",
                 "label": "Blocking Route",
                 "source": "app/client-hook-abort-reasons/client.tsx (17:12) @ UseParams
             > 17 |   useParams()
                  |            ^",
                 "stack": [
                   "UseParams app/client-hook-abort-reasons/client.tsx (17:12)",
                   "Page app/client-hook-abort-reasons/sync-io/use-params/[id]/page.tsx (7:7)",
                 ],
               },
             ]
            `)
          })

          it('should report data before sync IO and useSelectedLayoutSegments', async () => {
            const browser = await next.browser(
              '/client-hook-abort-reasons/sync-io/use-selected-layout-segments/some-id'
            )

            // Ideally we'd show everything, but sync IO prevents us from
            // reasoning about later parts of the prerender too much. In the
            // future, if we get clever and figure it out, we'll have to change
            // the snapshots.
            await expect(browser).toDisplayCollapsedRedbox(`
             [
               {
                 "description": "Next.js encountered the unstable value Date.now() in a Client Component.",
                 "environmentLabel": "Server",
                 "label": "Blocking Route",
                 "source": "app/client-hook-abort-reasons/client.tsx (12:8) @ SyncIO
             > 12 |   Date.now()
                  |        ^",
                 "stack": [
                   "SyncIO app/client-hook-abort-reasons/client.tsx (12:8)",
                   "Page app/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]/page.tsx (8:7)",
                 ],
               },
               {
                 "description": "Next.js encountered uncached data during prerendering.",
                 "environmentLabel": "Server",
                 "label": "Blocking Route",
                 "source": "app/client-hook-abort-reasons/data.tsx (2:9) @ DataSlot
             > 2 |   await new Promise((resolve) => setTimeout(resolve, 0))
                 |         ^",
                 "stack": [
                   "DataSlot app/client-hook-abort-reasons/data.tsx (2:9)",
                   "Page app/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]/page.tsx (7:7)",
                 ],
               },
             ]
            `)
          })

          it('should report data and useSelectedLayoutSegment before sync IO', async () => {
            const browser = await next.browser(
              '/client-hook-abort-reasons/sync-io/use-selected-layout-segment/some-id'
            )

            await expect(browser).toDisplayCollapsedRedbox(`
             [
               {
                 "description": "Next.js encountered the unstable value Date.now() in a Client Component.",
                 "environmentLabel": "Server",
                 "label": "Blocking Route",
                 "source": "app/client-hook-abort-reasons/client.tsx (12:8) @ SyncIO
             > 12 |   Date.now()
                  |        ^",
                 "stack": [
                   "SyncIO app/client-hook-abort-reasons/client.tsx (12:8)",
                   "Page app/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]/page.tsx (9:7)",
                 ],
               },
               {
                 "description": "Next.js encountered URL data useSelectedLayoutSegment() in a Client Component outside of Suspense.",
                 "environmentLabel": "Server",
                 "label": "Blocking Route",
                 "source": "app/client-hook-abort-reasons/client.tsx (32:27) @ UseSelectedLayoutSegment
             > 32 |   useSelectedLayoutSegment()
                  |                           ^",
                 "stack": [
                   "UseSelectedLayoutSegment app/client-hook-abort-reasons/client.tsx (32:27)",
                   "Page app/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]/page.tsx (8:7)",
                 ],
               },
               {
                 "description": "Next.js encountered uncached data during prerendering.",
                 "environmentLabel": "Server",
                 "label": "Blocking Route",
                 "source": "app/client-hook-abort-reasons/data.tsx (2:9) @ DataSlot
             > 2 |   await new Promise((resolve) => setTimeout(resolve, 0))
                 |         ^",
                 "stack": [
                   "DataSlot app/client-hook-abort-reasons/data.tsx (2:9)",
                   "Page app/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]/page.tsx (7:7)",
                 ],
               },
             ]
            `)
          })
        } else {
          // TODO(veil): Webpack's source map loader drops `ignoreList`, so
          // specialized hook errors in debug-prerender include Next.js
          // internals and select the internal `React.use()` frame for the
          // codeframe instead of the user hook callsite.
          it('should capture sync IO before useSearchParams and data', async () => {
            const output = await getFocusedPrerenderOutput(
              '/client-hook-abort-reasons/sync-io/use-search-params/[id]'
            )

            // Ideally we'd show everything, but sync IO prevents us from
            // reasoning about later parts of the prerender too much. In the
            // future, if we get clever and figure it out, we'll have to change
            // the snapshots.
            if (!isTurbopack) {
              if (isDebugPrerender) {
                expect(output).toMatchInlineSnapshot(`
                 "Error: Route "/client-hook-abort-reasons/sync-io/use-search-params/[id]": Next.js encountered the unstable value \`Date.now()\` in a Client Component.

                 This value would be evaluated during the prerender, instead of recomputed on each visit.

                 Ways to fix this:
                   - [stream] Wrap the Client Component in \`<Suspense fallback={...}>\`
                   - [defer] Move the read into a \`useEffect\` or event handler
                   - [measure] If the value is for telemetry, use a timing API such as \`performance.now()\`

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-current-time-client
                     at SyncIO (webpack:///app/client-hook-abort-reasons/client.tsx:12:8)
                     at Page (webpack:///app/client-hook-abort-reasons/sync-io/use-search-params/[id]/page.tsx:7:7)
                   10 |
                   11 | export function SyncIO() {
                 > 12 |   Date.now()
                      |        ^
                   13 |   return <p>sync IO slot</p>
                   14 | }
                   15 |
                 To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-search-params/[id]" in your browser to investigate the error.
                 Error occurred prerendering page "/client-hook-abort-reasons/sync-io/use-search-params/[id]". Read more: https://nextjs.org/docs/messages/prerender-error

                 > Export encountered errors on 1 path:
                 	/client-hook-abort-reasons/sync-io/use-search-params/[id]/page: /client-hook-abort-reasons/sync-io/use-search-params/[id]"
                `)
              } else {
                expect(output).toMatchInlineSnapshot(`
                 "Error: Route "/client-hook-abort-reasons/sync-io/use-search-params/[id]": Next.js encountered the unstable value \`Date.now()\` in a Client Component.

                 This value would be evaluated during the prerender, instead of recomputed on each visit.

                 Ways to fix this:
                   - [stream] Wrap the Client Component in \`<Suspense fallback={...}>\`
                   - [defer] Move the read into a \`useEffect\` or event handler
                   - [measure] If the value is for telemetry, use a timing API such as \`performance.now()\`

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-current-time-client
                     at a (<next-dist-dir>)
                 To get a more detailed stack trace and pinpoint the issue, try one of the following:
                   - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-search-params/[id]" in your browser to investigate the error.
                   - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
                 Error occurred prerendering page "/client-hook-abort-reasons/sync-io/use-search-params/[id]". Read more: https://nextjs.org/docs/messages/prerender-error
                 Export encountered an error on /client-hook-abort-reasons/sync-io/use-search-params/[id]/page: /client-hook-abort-reasons/sync-io/use-search-params/[id], exiting the build."
                `)
              }
              return
            }

            if (isDebugPrerender) {
              expect(output).toMatchInlineSnapshot(`
               "Error: Route "/client-hook-abort-reasons/sync-io/use-search-params/[id]": Next.js encountered the unstable value \`Date.now()\` in a Client Component.

               This value would be evaluated during the prerender, instead of recomputed on each visit.

               Ways to fix this:
                 - [stream] Wrap the Client Component in \`<Suspense fallback={...}>\`
                 - [defer] Move the read into a \`useEffect\` or event handler
                 - [measure] If the value is for telemetry, use a timing API such as \`performance.now()\`

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-current-time-client
                   at SyncIO (app/client-hook-abort-reasons/client.tsx:12:8)
                   at Page (app/client-hook-abort-reasons/sync-io/use-search-params/[id]/page.tsx:7:7)
                 10 |
                 11 | export function SyncIO() {
               > 12 |   Date.now()
                    |        ^
                 13 |   return <p>sync IO slot</p>
                 14 | }
                 15 |
               To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-search-params/[id]" in your browser to investigate the error.
               Error occurred prerendering page "/client-hook-abort-reasons/sync-io/use-search-params/[id]". Read more: https://nextjs.org/docs/messages/prerender-error

               > Export encountered errors on 1 path:
               	/client-hook-abort-reasons/sync-io/use-search-params/[id]/page: /client-hook-abort-reasons/sync-io/use-search-params/[id]"
              `)
            } else {
              expect(output).toMatchInlineSnapshot(`
               "Error: Route "/client-hook-abort-reasons/sync-io/use-search-params/[id]": Next.js encountered the unstable value \`Date.now()\` in a Client Component.

               This value would be evaluated during the prerender, instead of recomputed on each visit.

               Ways to fix this:
                 - [stream] Wrap the Client Component in \`<Suspense fallback={...}>\`
                 - [defer] Move the read into a \`useEffect\` or event handler
                 - [measure] If the value is for telemetry, use a timing API such as \`performance.now()\`

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-current-time-client
                   at <unknown> (app/client-hook-abort-reasons/client.tsx:12:8)
                 10 |
                 11 | export function SyncIO() {
               > 12 |   Date.now()
                    |        ^
                 13 |   return <p>sync IO slot</p>
                 14 | }
                 15 |
               To get a more detailed stack trace and pinpoint the issue, try one of the following:
                 - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-search-params/[id]" in your browser to investigate the error.
                 - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
               Error occurred prerendering page "/client-hook-abort-reasons/sync-io/use-search-params/[id]". Read more: https://nextjs.org/docs/messages/prerender-error
               Export encountered an error on /client-hook-abort-reasons/sync-io/use-search-params/[id]/page: /client-hook-abort-reasons/sync-io/use-search-params/[id], exiting the build."
              `)
            }
          })

          it('should capture sync IO before data and usePathname', async () => {
            const output = await getFocusedPrerenderOutput(
              '/client-hook-abort-reasons/sync-io/use-pathname/[id]'
            )

            // Ideally we'd show everything, but sync IO prevents us from
            // reasoning about later parts of the prerender too much. In the
            // future, if we get clever and figure it out, we'll have to change
            // the snapshots.
            if (!isTurbopack) {
              if (isDebugPrerender) {
                expect(output).toMatchInlineSnapshot(`
                 "Error: Route "/client-hook-abort-reasons/sync-io/use-pathname/[id]": Next.js encountered the unstable value \`Date.now()\` in a Client Component.

                 This value would be evaluated during the prerender, instead of recomputed on each visit.

                 Ways to fix this:
                   - [stream] Wrap the Client Component in \`<Suspense fallback={...}>\`
                   - [defer] Move the read into a \`useEffect\` or event handler
                   - [measure] If the value is for telemetry, use a timing API such as \`performance.now()\`

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-current-time-client
                     at SyncIO (webpack:///app/client-hook-abort-reasons/client.tsx:12:8)
                     at Page (webpack:///app/client-hook-abort-reasons/sync-io/use-pathname/[id]/page.tsx:7:7)
                   10 |
                   11 | export function SyncIO() {
                 > 12 |   Date.now()
                      |        ^
                   13 |   return <p>sync IO slot</p>
                   14 | }
                   15 |
                 To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-pathname/[id]" in your browser to investigate the error.
                 Error occurred prerendering page "/client-hook-abort-reasons/sync-io/use-pathname/[id]". Read more: https://nextjs.org/docs/messages/prerender-error

                 > Export encountered errors on 1 path:
                 	/client-hook-abort-reasons/sync-io/use-pathname/[id]/page: /client-hook-abort-reasons/sync-io/use-pathname/[id]"
                `)
              } else {
                expect(output).toMatchInlineSnapshot(`
                 "Error: Route "/client-hook-abort-reasons/sync-io/use-pathname/[id]": Next.js encountered the unstable value \`Date.now()\` in a Client Component.

                 This value would be evaluated during the prerender, instead of recomputed on each visit.

                 Ways to fix this:
                   - [stream] Wrap the Client Component in \`<Suspense fallback={...}>\`
                   - [defer] Move the read into a \`useEffect\` or event handler
                   - [measure] If the value is for telemetry, use a timing API such as \`performance.now()\`

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-current-time-client
                     at a (<next-dist-dir>)
                 To get a more detailed stack trace and pinpoint the issue, try one of the following:
                   - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-pathname/[id]" in your browser to investigate the error.
                   - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
                 Error occurred prerendering page "/client-hook-abort-reasons/sync-io/use-pathname/[id]". Read more: https://nextjs.org/docs/messages/prerender-error
                 Export encountered an error on /client-hook-abort-reasons/sync-io/use-pathname/[id]/page: /client-hook-abort-reasons/sync-io/use-pathname/[id], exiting the build."
                `)
              }
              return
            }

            if (isDebugPrerender) {
              expect(output).toMatchInlineSnapshot(`
               "Error: Route "/client-hook-abort-reasons/sync-io/use-pathname/[id]": Next.js encountered the unstable value \`Date.now()\` in a Client Component.

               This value would be evaluated during the prerender, instead of recomputed on each visit.

               Ways to fix this:
                 - [stream] Wrap the Client Component in \`<Suspense fallback={...}>\`
                 - [defer] Move the read into a \`useEffect\` or event handler
                 - [measure] If the value is for telemetry, use a timing API such as \`performance.now()\`

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-current-time-client
                   at SyncIO (app/client-hook-abort-reasons/client.tsx:12:8)
                   at Page (app/client-hook-abort-reasons/sync-io/use-pathname/[id]/page.tsx:7:7)
                 10 |
                 11 | export function SyncIO() {
               > 12 |   Date.now()
                    |        ^
                 13 |   return <p>sync IO slot</p>
                 14 | }
                 15 |
               To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-pathname/[id]" in your browser to investigate the error.
               Error occurred prerendering page "/client-hook-abort-reasons/sync-io/use-pathname/[id]". Read more: https://nextjs.org/docs/messages/prerender-error

               > Export encountered errors on 1 path:
               	/client-hook-abort-reasons/sync-io/use-pathname/[id]/page: /client-hook-abort-reasons/sync-io/use-pathname/[id]"
              `)
            } else {
              expect(output).toMatchInlineSnapshot(`
               "Error: Route "/client-hook-abort-reasons/sync-io/use-pathname/[id]": Next.js encountered the unstable value \`Date.now()\` in a Client Component.

               This value would be evaluated during the prerender, instead of recomputed on each visit.

               Ways to fix this:
                 - [stream] Wrap the Client Component in \`<Suspense fallback={...}>\`
                 - [defer] Move the read into a \`useEffect\` or event handler
                 - [measure] If the value is for telemetry, use a timing API such as \`performance.now()\`

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-current-time-client
                   at <unknown> (app/client-hook-abort-reasons/client.tsx:12:8)
                 10 |
                 11 | export function SyncIO() {
               > 12 |   Date.now()
                    |        ^
                 13 |   return <p>sync IO slot</p>
                 14 | }
                 15 |
               To get a more detailed stack trace and pinpoint the issue, try one of the following:
                 - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-pathname/[id]" in your browser to investigate the error.
                 - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
               Error occurred prerendering page "/client-hook-abort-reasons/sync-io/use-pathname/[id]". Read more: https://nextjs.org/docs/messages/prerender-error
               Export encountered an error on /client-hook-abort-reasons/sync-io/use-pathname/[id]/page: /client-hook-abort-reasons/sync-io/use-pathname/[id], exiting the build."
              `)
            }
          })

          it('should capture useParams before sync IO and data', async () => {
            const output = await getFocusedPrerenderOutput(
              '/client-hook-abort-reasons/sync-io/use-params/[id]'
            )

            // Ideally we'd show everything, but sync IO prevents us from
            // reasoning about later parts of the prerender too much. In the
            // future, if we get clever and figure it out, we'll have to change
            // the snapshots.
            if (!isTurbopack) {
              if (isDebugPrerender) {
                expect(output).toMatchInlineSnapshot(`
                 "Error: Route "/client-hook-abort-reasons/sync-io/use-params/[id]": Next.js encountered the unstable value \`Date.now()\` in a Client Component.

                 This value would be evaluated during the prerender, instead of recomputed on each visit.

                 Ways to fix this:
                   - [stream] Wrap the Client Component in \`<Suspense fallback={...}>\`
                   - [defer] Move the read into a \`useEffect\` or event handler
                   - [measure] If the value is for telemetry, use a timing API such as \`performance.now()\`

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-current-time-client
                     at SyncIO (webpack:///app/client-hook-abort-reasons/client.tsx:12:8)
                     at Page (webpack:///app/client-hook-abort-reasons/sync-io/use-params/[id]/page.tsx:8:7)
                   10 |
                   11 | export function SyncIO() {
                 > 12 |   Date.now()
                      |        ^
                   13 |   return <p>sync IO slot</p>
                   14 | }
                   15 |
                 To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-params/[id]" in your browser to investigate the error.
                 Error: Route "/client-hook-abort-reasons/sync-io/use-params/[id]": Next.js encountered URL data \`useParams()\` in a Client Component outside of \`<Suspense>\`.

                 This blocks prerendering because the value is only available at runtime.

                 Ways to fix this:
                   - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                     at useParams (<next-dist-dir>)
                     at UseParams (webpack:///app/client-hook-abort-reasons/client.tsx:17:12)
                     at Page (webpack:///app/client-hook-abort-reasons/sync-io/use-params/[id]/page.tsx:7:7)
                   215 | // Client components API
                   216 | export function useParams<T extends Params = Params>(): T {
                 > 217 |   useDynamicRouteParams?.('useParams()')
                       |                        ^
                   218 |
                   219 |   const params = useContext(PathParamsContext) as T
                   220 | {
                   digest: 'CLIENT_HOOK_DYNAMIC'
                 }
                 To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-params/[id]" in your browser to investigate the error.
                 Error occurred prerendering page "/client-hook-abort-reasons/sync-io/use-params/[id]". Read more: https://nextjs.org/docs/messages/prerender-error

                 > Export encountered errors on 1 path:
                 	/client-hook-abort-reasons/sync-io/use-params/[id]/page: /client-hook-abort-reasons/sync-io/use-params/[id]"
                `)
              } else {
                expect(output).toMatchInlineSnapshot(`
                 "Error: Route "/client-hook-abort-reasons/sync-io/use-params/[id]": Next.js encountered the unstable value \`Date.now()\` in a Client Component.

                 This value would be evaluated during the prerender, instead of recomputed on each visit.

                 Ways to fix this:
                   - [stream] Wrap the Client Component in \`<Suspense fallback={...}>\`
                   - [defer] Move the read into a \`useEffect\` or event handler
                   - [measure] If the value is for telemetry, use a timing API such as \`performance.now()\`

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-current-time-client
                     at a (<next-dist-dir>)
                 To get a more detailed stack trace and pinpoint the issue, try one of the following:
                   - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-params/[id]" in your browser to investigate the error.
                   - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
                 Error: Route "/client-hook-abort-reasons/sync-io/use-params/[id]": Next.js encountered URL data \`useParams()\` in a Client Component outside of \`<Suspense>\`.

                 This blocks prerendering because the value is only available at runtime.

                 Ways to fix this:
                   - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at z (<next-dist-dir>)
                     at a (<next-dist-dir>)
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at z (<next-dist-dir>)
                     at a (<next-dist-dir>)
                     at body (<anonymous>)
                     at html (<anonymous>) {
                   digest: 'CLIENT_HOOK_DYNAMIC'
                 }
                 To get a more detailed stack trace and pinpoint the issue, try one of the following:
                   - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-params/[id]" in your browser to investigate the error.
                   - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
                 Error occurred prerendering page "/client-hook-abort-reasons/sync-io/use-params/[id]". Read more: https://nextjs.org/docs/messages/prerender-error
                 Export encountered an error on /client-hook-abort-reasons/sync-io/use-params/[id]/page: /client-hook-abort-reasons/sync-io/use-params/[id], exiting the build."
                `)
              }
              return
            }

            if (isDebugPrerender) {
              expect(output).toMatchInlineSnapshot(`
               "Error: Route "/client-hook-abort-reasons/sync-io/use-params/[id]": Next.js encountered the unstable value \`Date.now()\` in a Client Component.

               This value would be evaluated during the prerender, instead of recomputed on each visit.

               Ways to fix this:
                 - [stream] Wrap the Client Component in \`<Suspense fallback={...}>\`
                 - [defer] Move the read into a \`useEffect\` or event handler
                 - [measure] If the value is for telemetry, use a timing API such as \`performance.now()\`

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-current-time-client
                   at SyncIO (app/client-hook-abort-reasons/client.tsx:12:8)
                   at Page (app/client-hook-abort-reasons/sync-io/use-params/[id]/page.tsx:8:7)
                 10 |
                 11 | export function SyncIO() {
               > 12 |   Date.now()
                    |        ^
                 13 |   return <p>sync IO slot</p>
                 14 | }
                 15 |
               To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-params/[id]" in your browser to investigate the error.
               Error: Route "/client-hook-abort-reasons/sync-io/use-params/[id]": Next.js encountered URL data \`useParams()\` in a Client Component outside of \`<Suspense>\`.

               This blocks prerendering because the value is only available at runtime.

               Ways to fix this:
                 - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                   at UseParams (app/client-hook-abort-reasons/client.tsx:17:12)
                   at Page (app/client-hook-abort-reasons/sync-io/use-params/[id]/page.tsx:7:7)
                 15 |
                 16 | export function UseParams() {
               > 17 |   useParams()
                    |            ^
                 18 |   return <p>hook slot: useParams</p>
                 19 | }
                 20 | {
                 digest: 'CLIENT_HOOK_DYNAMIC'
               }
               To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-params/[id]" in your browser to investigate the error.
               Error occurred prerendering page "/client-hook-abort-reasons/sync-io/use-params/[id]". Read more: https://nextjs.org/docs/messages/prerender-error

               > Export encountered errors on 1 path:
               	/client-hook-abort-reasons/sync-io/use-params/[id]/page: /client-hook-abort-reasons/sync-io/use-params/[id]"
              `)
            } else {
              expect(output).toMatchInlineSnapshot(`
               "Error: Route "/client-hook-abort-reasons/sync-io/use-params/[id]": Next.js encountered the unstable value \`Date.now()\` in a Client Component.

               This value would be evaluated during the prerender, instead of recomputed on each visit.

               Ways to fix this:
                 - [stream] Wrap the Client Component in \`<Suspense fallback={...}>\`
                 - [defer] Move the read into a \`useEffect\` or event handler
                 - [measure] If the value is for telemetry, use a timing API such as \`performance.now()\`

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-current-time-client
                   at <unknown> (app/client-hook-abort-reasons/client.tsx:12:8)
                 10 |
                 11 | export function SyncIO() {
               > 12 |   Date.now()
                    |        ^
                 13 |   return <p>sync IO slot</p>
                 14 | }
                 15 |
               To get a more detailed stack trace and pinpoint the issue, try one of the following:
                 - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-params/[id]" in your browser to investigate the error.
                 - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
               Error: Route "/client-hook-abort-reasons/sync-io/use-params/[id]": Next.js encountered URL data \`useParams()\` in a Client Component outside of \`<Suspense>\`.

               This blocks prerendering because the value is only available at runtime.

               Ways to fix this:
                 - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                   at <unknown> (app/client-hook-abort-reasons/client.tsx:17:12)
                   at body (<anonymous>)
                   at html (<anonymous>)
                 15 |
                 16 | export function UseParams() {
               > 17 |   useParams()
                    |            ^
                 18 |   return <p>hook slot: useParams</p>
                 19 | }
                 20 | {
                 digest: 'CLIENT_HOOK_DYNAMIC'
               }
               To get a more detailed stack trace and pinpoint the issue, try one of the following:
                 - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-params/[id]" in your browser to investigate the error.
                 - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
               Error occurred prerendering page "/client-hook-abort-reasons/sync-io/use-params/[id]". Read more: https://nextjs.org/docs/messages/prerender-error
               Export encountered an error on /client-hook-abort-reasons/sync-io/use-params/[id]/page: /client-hook-abort-reasons/sync-io/use-params/[id], exiting the build."
              `)
            }
          })

          it('should capture data before sync IO and useSelectedLayoutSegments', async () => {
            const output = await getFocusedPrerenderOutput(
              '/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]'
            )

            // Ideally we'd show everything, but sync IO prevents us from
            // reasoning about later parts of the prerender too much. In the
            // future, if we get clever and figure it out, we'll have to change
            // the snapshots.
            if (!isTurbopack) {
              if (isDebugPrerender) {
                expect(output).toMatchInlineSnapshot(`
                 "Error: Route "/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]": Next.js encountered the unstable value \`Date.now()\` in a Client Component.

                 This value would be evaluated during the prerender, instead of recomputed on each visit.

                 Ways to fix this:
                   - [stream] Wrap the Client Component in \`<Suspense fallback={...}>\`
                   - [defer] Move the read into a \`useEffect\` or event handler
                   - [measure] If the value is for telemetry, use a timing API such as \`performance.now()\`

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-current-time-client
                     at SyncIO (webpack:///app/client-hook-abort-reasons/client.tsx:12:8)
                     at Page (webpack:///app/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]/page.tsx:8:7)
                   10 |
                   11 | export function SyncIO() {
                 > 12 |   Date.now()
                      |        ^
                   13 |   return <p>sync IO slot</p>
                   14 | }
                   15 |
                 To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]" in your browser to investigate the error.
                 Error: Route "/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]": Next.js encountered uncached or runtime data during prerendering.

                 \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

                 Ways to fix this:
                   - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                   - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                     at DataSlot (webpack:///app/client-hook-abort-reasons/data.tsx:1:23)
                     at Page (webpack:///app/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]/page.tsx:7:7)
                 > 1 | export async function DataSlot() {
                     |                       ^
                   2 |   await new Promise((resolve) => setTimeout(resolve, 0))
                   3 |   return <p>data slot</p>
                   4 | }
                 To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]" in your browser to investigate the error.
                 Error occurred prerendering page "/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]". Read more: https://nextjs.org/docs/messages/prerender-error

                 > Export encountered errors on 1 path:
                 	/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]/page: /client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]"
                `)
              } else {
                expect(output).toMatchInlineSnapshot(`
                 "Error: Route "/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]": Next.js encountered the unstable value \`Date.now()\` in a Client Component.

                 This value would be evaluated during the prerender, instead of recomputed on each visit.

                 Ways to fix this:
                   - [stream] Wrap the Client Component in \`<Suspense fallback={...}>\`
                   - [defer] Move the read into a \`useEffect\` or event handler
                   - [measure] If the value is for telemetry, use a timing API such as \`performance.now()\`

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-current-time-client
                     at a (<next-dist-dir>)
                 To get a more detailed stack trace and pinpoint the issue, try one of the following:
                   - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]" in your browser to investigate the error.
                   - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
                 Error: Route "/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]": Next.js encountered uncached or runtime data during prerendering.

                 \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

                 Ways to fix this:
                   - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                   - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at z (<next-dist-dir>)
                     at a (<next-dist-dir>)
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at z (<next-dist-dir>)
                     at body (<anonymous>)
                     at html (<anonymous>)
                 To get a more detailed stack trace and pinpoint the issue, try one of the following:
                   - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]" in your browser to investigate the error.
                   - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
                 Error occurred prerendering page "/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]". Read more: https://nextjs.org/docs/messages/prerender-error
                 Export encountered an error on /client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]/page: /client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id], exiting the build."
                `)
              }
              return
            }

            if (isDebugPrerender) {
              expect(output).toMatchInlineSnapshot(`
               "Error: Route "/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]": Next.js encountered the unstable value \`Date.now()\` in a Client Component.

               This value would be evaluated during the prerender, instead of recomputed on each visit.

               Ways to fix this:
                 - [stream] Wrap the Client Component in \`<Suspense fallback={...}>\`
                 - [defer] Move the read into a \`useEffect\` or event handler
                 - [measure] If the value is for telemetry, use a timing API such as \`performance.now()\`

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-current-time-client
                   at SyncIO (app/client-hook-abort-reasons/client.tsx:12:8)
                   at Page (app/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]/page.tsx:8:7)
                 10 |
                 11 | export function SyncIO() {
               > 12 |   Date.now()
                    |        ^
                 13 |   return <p>sync IO slot</p>
                 14 | }
                 15 |
               To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]" in your browser to investigate the error.
               Error: Route "/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]": Next.js encountered uncached or runtime data during prerendering.

               \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

               Ways to fix this:
                 - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                 - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                   at DataSlot (app/client-hook-abort-reasons/data.tsx:1:23)
                   at Page (app/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]/page.tsx:7:7)
               > 1 | export async function DataSlot() {
                   |                       ^
                 2 |   await new Promise((resolve) => setTimeout(resolve, 0))
                 3 |   return <p>data slot</p>
                 4 | }
               To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]" in your browser to investigate the error.
               Error occurred prerendering page "/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]". Read more: https://nextjs.org/docs/messages/prerender-error

               > Export encountered errors on 1 path:
               	/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]/page: /client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]"
              `)
            } else {
              expect(output).toMatchInlineSnapshot(`
               "Error: Route "/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]": Next.js encountered the unstable value \`Date.now()\` in a Client Component.

               This value would be evaluated during the prerender, instead of recomputed on each visit.

               Ways to fix this:
                 - [stream] Wrap the Client Component in \`<Suspense fallback={...}>\`
                 - [defer] Move the read into a \`useEffect\` or event handler
                 - [measure] If the value is for telemetry, use a timing API such as \`performance.now()\`

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-current-time-client
                   at <unknown> (app/client-hook-abort-reasons/client.tsx:12:8)
                 10 |
                 11 | export function SyncIO() {
               > 12 |   Date.now()
                    |        ^
                 13 |   return <p>sync IO slot</p>
                 14 | }
                 15 |
               To get a more detailed stack trace and pinpoint the issue, try one of the following:
                 - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]" in your browser to investigate the error.
                 - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
               Error: Route "/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]": Next.js encountered uncached or runtime data during prerendering.

               \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

               Ways to fix this:
                 - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                 - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                   at body (<anonymous>)
                   at html (<anonymous>)
               To get a more detailed stack trace and pinpoint the issue, try one of the following:
                 - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]" in your browser to investigate the error.
                 - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
               Error occurred prerendering page "/client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]". Read more: https://nextjs.org/docs/messages/prerender-error
               Export encountered an error on /client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id]/page: /client-hook-abort-reasons/sync-io/use-selected-layout-segments/[id], exiting the build."
              `)
            }
          })

          it('should capture data and useSelectedLayoutSegment before sync IO', async () => {
            const output = await getFocusedPrerenderOutput(
              '/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]'
            )

            if (!isTurbopack) {
              if (isDebugPrerender) {
                expect(output).toMatchInlineSnapshot(`
                 "Error: Route "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]": Next.js encountered the unstable value \`Date.now()\` in a Client Component.

                 This value would be evaluated during the prerender, instead of recomputed on each visit.

                 Ways to fix this:
                   - [stream] Wrap the Client Component in \`<Suspense fallback={...}>\`
                   - [defer] Move the read into a \`useEffect\` or event handler
                   - [measure] If the value is for telemetry, use a timing API such as \`performance.now()\`

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-current-time-client
                     at SyncIO (webpack:///app/client-hook-abort-reasons/client.tsx:12:8)
                     at Page (webpack:///app/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]/page.tsx:9:7)
                   10 |
                   11 | export function SyncIO() {
                 > 12 |   Date.now()
                      |        ^
                   13 |   return <p>sync IO slot</p>
                   14 | }
                   15 |
                 To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]" in your browser to investigate the error.
                 Error: Route "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]": Next.js encountered uncached or runtime data during prerendering.

                 \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

                 Ways to fix this:
                   - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                   - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                     at DataSlot (webpack:///app/client-hook-abort-reasons/data.tsx:1:23)
                     at Page (webpack:///app/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]/page.tsx:7:7)
                 > 1 | export async function DataSlot() {
                     |                       ^
                   2 |   await new Promise((resolve) => setTimeout(resolve, 0))
                   3 |   return <p>data slot</p>
                   4 | }
                 To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]" in your browser to investigate the error.
                 Error: Route "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]": Next.js encountered URL data \`useSelectedLayoutSegment()\` in a Client Component outside of \`<Suspense>\`.

                 This blocks prerendering because the value is only available at runtime.

                 Ways to fix this:
                   - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                     at useSelectedLayoutSegment (<next-dist-dir>)
                     at UseSelectedLayoutSegment (webpack:///app/client-hook-abort-reasons/client.tsx:32:27)
                     at Page (webpack:///app/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]/page.tsx:8:7)
                   324 |   parallelRouteKey: string = 'children'
                   325 | ): string | null {
                 > 326 |   useDynamicRouteParams?.('useSelectedLayoutSegment()')
                       |                        ^
                   327 |   const navigationPromises = useContext(NavigationPromisesContext)
                   328 |   const selectedLayoutSegments = useSelectedLayoutSegments(parallelRouteKey)
                   329 | {
                   digest: 'CLIENT_HOOK_DYNAMIC'
                 }
                 To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]" in your browser to investigate the error.
                 Error occurred prerendering page "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]". Read more: https://nextjs.org/docs/messages/prerender-error

                 > Export encountered errors on 1 path:
                 	/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]/page: /client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]"
                `)
              } else {
                expect(output).toMatchInlineSnapshot(`
                 "Error: Route "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]": Next.js encountered the unstable value \`Date.now()\` in a Client Component.

                 This value would be evaluated during the prerender, instead of recomputed on each visit.

                 Ways to fix this:
                   - [stream] Wrap the Client Component in \`<Suspense fallback={...}>\`
                   - [defer] Move the read into a \`useEffect\` or event handler
                   - [measure] If the value is for telemetry, use a timing API such as \`performance.now()\`

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-current-time-client
                     at a (<next-dist-dir>)
                 To get a more detailed stack trace and pinpoint the issue, try one of the following:
                   - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]" in your browser to investigate the error.
                   - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
                 Error: Route "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]": Next.js encountered URL data \`useSelectedLayoutSegment()\` in a Client Component outside of \`<Suspense>\`.

                 This blocks prerendering because the value is only available at runtime.

                 Ways to fix this:
                   - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at z (<next-dist-dir>)
                     at a (<next-dist-dir>)
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at z (<next-dist-dir>)
                     at a (<next-dist-dir>)
                     at body (<anonymous>)
                     at html (<anonymous>) {
                   digest: 'CLIENT_HOOK_DYNAMIC'
                 }
                 To get a more detailed stack trace and pinpoint the issue, try one of the following:
                   - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]" in your browser to investigate the error.
                   - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
                 Error: Route "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]": Next.js encountered uncached or runtime data during prerendering.

                 \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

                 Ways to fix this:
                   - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                   - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                   - [block] Set \`export const instant = false\` to allow a blocking route

                 Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at z (<next-dist-dir>)
                     at a (<next-dist-dir>)
                     at b (<next-dist-dir>)
                     at c (<next-dist-dir>)
                     at d (<next-dist-dir>)
                     at e (<next-dist-dir>)
                     at f (<next-dist-dir>)
                     at g (<next-dist-dir>)
                     at h (<next-dist-dir>)
                     at i (<next-dist-dir>)
                     at j (<next-dist-dir>)
                     at k (<next-dist-dir>)
                     at l (<next-dist-dir>)
                     at m (<next-dist-dir>)
                     at n (<next-dist-dir>)
                     at o (<next-dist-dir>)
                     at p (<next-dist-dir>)
                     at q (<next-dist-dir>)
                     at r (<next-dist-dir>)
                     at s (<next-dist-dir>)
                     at t (<next-dist-dir>)
                     at u (<next-dist-dir>)
                     at v (<next-dist-dir>)
                     at w (<next-dist-dir>)
                     at x (<next-dist-dir>)
                     at y (<next-dist-dir>)
                     at z (<next-dist-dir>)
                     at body (<anonymous>)
                     at html (<anonymous>)
                 To get a more detailed stack trace and pinpoint the issue, try one of the following:
                   - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]" in your browser to investigate the error.
                   - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
                 Error occurred prerendering page "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]". Read more: https://nextjs.org/docs/messages/prerender-error
                 Export encountered an error on /client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]/page: /client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id], exiting the build."
                `)
              }
              return
            }

            if (isDebugPrerender) {
              expect(output).toMatchInlineSnapshot(`
               "Error: Route "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]": Next.js encountered the unstable value \`Date.now()\` in a Client Component.

               This value would be evaluated during the prerender, instead of recomputed on each visit.

               Ways to fix this:
                 - [stream] Wrap the Client Component in \`<Suspense fallback={...}>\`
                 - [defer] Move the read into a \`useEffect\` or event handler
                 - [measure] If the value is for telemetry, use a timing API such as \`performance.now()\`

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-current-time-client
                   at SyncIO (app/client-hook-abort-reasons/client.tsx:12:8)
                   at Page (app/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]/page.tsx:9:7)
                 10 |
                 11 | export function SyncIO() {
               > 12 |   Date.now()
                    |        ^
                 13 |   return <p>sync IO slot</p>
                 14 | }
                 15 |
               To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]" in your browser to investigate the error.
               Error: Route "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]": Next.js encountered uncached or runtime data during prerendering.

               \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

               Ways to fix this:
                 - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                 - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                   at DataSlot (app/client-hook-abort-reasons/data.tsx:1:23)
                   at Page (app/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]/page.tsx:7:7)
               > 1 | export async function DataSlot() {
                   |                       ^
                 2 |   await new Promise((resolve) => setTimeout(resolve, 0))
                 3 |   return <p>data slot</p>
                 4 | }
               To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]" in your browser to investigate the error.
               Error: Route "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]": Next.js encountered URL data \`useSelectedLayoutSegment()\` in a Client Component outside of \`<Suspense>\`.

               This blocks prerendering because the value is only available at runtime.

               Ways to fix this:
                 - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                   at UseSelectedLayoutSegment (app/client-hook-abort-reasons/client.tsx:32:27)
                   at Page (app/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]/page.tsx:8:7)
                 30 |
                 31 | export function UseSelectedLayoutSegment() {
               > 32 |   useSelectedLayoutSegment()
                    |                           ^
                 33 |   return <p>hook slot: useSelectedLayoutSegment</p>
                 34 | }
                 35 | {
                 digest: 'CLIENT_HOOK_DYNAMIC'
               }
               To debug the issue, start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]" in your browser to investigate the error.
               Error occurred prerendering page "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]". Read more: https://nextjs.org/docs/messages/prerender-error

               > Export encountered errors on 1 path:
               	/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]/page: /client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]"
              `)
            } else {
              expect(output).toMatchInlineSnapshot(`
               "Error: Route "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]": Next.js encountered the unstable value \`Date.now()\` in a Client Component.

               This value would be evaluated during the prerender, instead of recomputed on each visit.

               Ways to fix this:
                 - [stream] Wrap the Client Component in \`<Suspense fallback={...}>\`
                 - [defer] Move the read into a \`useEffect\` or event handler
                 - [measure] If the value is for telemetry, use a timing API such as \`performance.now()\`

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-current-time-client
                   at <unknown> (app/client-hook-abort-reasons/client.tsx:12:8)
                 10 |
                 11 | export function SyncIO() {
               > 12 |   Date.now()
                    |        ^
                 13 |   return <p>sync IO slot</p>
                 14 | }
                 15 |
               To get a more detailed stack trace and pinpoint the issue, try one of the following:
                 - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]" in your browser to investigate the error.
                 - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
               Error: Route "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]": Next.js encountered URL data \`useSelectedLayoutSegment()\` in a Client Component outside of \`<Suspense>\`.

               This blocks prerendering because the value is only available at runtime.

               Ways to fix this:
                 - [stream] Wrap the component in \`<Suspense fallback={...}>\` so the hook value streams in after prerendering
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-client-hook
                   at <unknown> (app/client-hook-abort-reasons/client.tsx:32:27)
                   at body (<anonymous>)
                   at html (<anonymous>)
                 30 |
                 31 | export function UseSelectedLayoutSegment() {
               > 32 |   useSelectedLayoutSegment()
                    |                           ^
                 33 |   return <p>hook slot: useSelectedLayoutSegment</p>
                 34 | }
                 35 | {
                 digest: 'CLIENT_HOOK_DYNAMIC'
               }
               To get a more detailed stack trace and pinpoint the issue, try one of the following:
                 - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]" in your browser to investigate the error.
                 - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
               Error: Route "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]": Next.js encountered uncached or runtime data during prerendering.

               \`fetch(...)\`, \`cookies()\`, \`headers()\`, \`params\`, \`searchParams\`, or \`connection()\` accessed outside of \`<Suspense>\` prevents the route from being prerendered, blocking the page load and leading to a slower user experience.

               Ways to fix this:
                 - [stream] Provide a placeholder with \`<Suspense fallback={...}>\` around the data access
                 - [cache] For uncached data (\`fetch\`, database calls): cache the access with \`"use cache"\` (does not apply to \`connection()\`)
                 - [block] Set \`export const instant = false\` to allow a blocking route

               Learn more: https://nextjs.org/docs/messages/blocking-prerender-dynamic
                   at body (<anonymous>)
                   at html (<anonymous>)
               To get a more detailed stack trace and pinpoint the issue, try one of the following:
                 - Start the app in development mode by running \`next dev\`, then open "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]" in your browser to investigate the error.
                 - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
               Error occurred prerendering page "/client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]". Read more: https://nextjs.org/docs/messages/prerender-error
               Export encountered an error on /client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id]/page: /client-hook-abort-reasons/sync-io/use-selected-layout-segment/[id], exiting the build."
              `)
            }
          })
        }
      })

      describe('when the static shell can be empty', () => {
        if (!isNextDev) {
          const buildRoute = async (pathname: string) => {
            const args = [
              '--experimental-build-mode',
              'generate',
              '--debug-build-paths',
              `app${pathname}/page.tsx`,
            ]

            if (isDebugPrerender) {
              args.push('--debug-prerender')
            }

            const { exitCode } = await next.build({ args })
            const output = next.cliOutput.slice(cliOutputLength)

            return { exitCode, output }
          }

          it('should name usePathname when it is used outside Suspense', async () => {
            const pathname =
              '/client-hook-abort-reasons/instant-false/use-pathname/[id]'
            const { exitCode, output } = await buildRoute(pathname)

            expect(exitCode).not.toBe(0)
            expect(output).toContain(
              `Route "${pathname}": Next.js encountered URL data \`usePathname()\` in a Client Component outside of \`<Suspense>\`.`
            )
            expect(output).toContain(
              'Wrap the component in `<Suspense fallback={...}>`'
            )
            // The route already sets `instant = false`, so don't suggest it.
            expect(output).not.toContain('export const instant = false')
            expect(output).not.toContain(
              'client rendering was requested outside a Suspense boundary'
            )
            expect(output).not.toContain('Render in Browser')

            if (isTurbopack) {
              expect(output).toMatch(
                /app\/client-hook-abort-reasons\/client\.tsx:\d+:\d+/
              )
              expect(output).toMatch(/>\s+\d+\s+\|\s+usePathname\(\)/)
              if (isDebugPrerender) {
                expect(output).toMatch(
                  /at UsePathname \([^)]*app\/client-hook-abort-reasons\/client\.tsx:\d+:\d+\)/
                )
              }
            }
          })

          it('should name useSearchParams on a static-navigation route', async () => {
            const pathname =
              '/client-hook-abort-reasons/instant-false/static-navigation'
            const { exitCode, output } = await buildRoute(pathname)

            expect(exitCode).not.toBe(0)
            expect(output).toContain(
              `Route "${pathname}": Next.js encountered URL data \`useSearchParams()\` in a Client Component outside of \`<Suspense>\`.`
            )
            expect(output).not.toContain('export const instant = false')
            expect(output).not.toContain('Render in Browser')
          })

          it('should recommend Suspense for other client suspensions', async () => {
            const pathname =
              '/client-hook-abort-reasons/instant-false/client-io'
            const { exitCode, output } = await buildRoute(pathname)

            expect(exitCode).not.toBe(0)
            expect(output).toContain(
              `Route "${pathname}": A Client Component suspended during prerendering outside of \`<Suspense>\`.`
            )
            expect(output).toContain(
              'Wrap the component in `<Suspense fallback={...}>`'
            )
            expect(output).not.toContain('export const instant = false')
            expect(output).not.toContain('Render in Browser')
            if (isDebugPrerender && isTurbopack) {
              expect(output).toMatch(
                /at ClientIO \([^)]*client-io\/client\.tsx:\d+:\d+\)/
              )
            }
          })

          it('should name usePathname in a build-time fallback shell', async () => {
            const pathname = '/client-hook-abort-reasons/fallback-shell/[id]'
            const { exitCode, output } = await buildRoute(pathname)

            expect(exitCode).not.toBe(0)
            expect(output).toContain(
              `Route "${pathname}": Next.js encountered URL data \`usePathname()\` in a Client Component outside of \`<Suspense>\`.`
            )
            expect(output).not.toContain('export const instant = false')
            expect(output).not.toContain('Render in Browser')
          })

          it('should name sync IO when it is used outside Suspense', async () => {
            const pathname =
              '/client-hook-abort-reasons/instant-false/sync-io/[id]'
            const { exitCode, output } = await buildRoute(pathname)

            expect(exitCode).not.toBe(0)
            expect(output).toContain(`Route "${pathname}": Next.js encountered`)
            expect(output).toContain('`Date.now()`')
            expect(output).not.toContain(
              'client rendering was requested outside a Suspense boundary'
            )
            expect(output).not.toContain('Render in Browser')

            if (isDebugPrerender && isTurbopack) {
              expect(output).toMatch(
                /at SyncIO \([^)]*app\/client-hook-abort-reasons\/client\.tsx:\d+:\d+\)/
              )
            }
          })

          it('should build usePathname inside Suspense', async () => {
            const { exitCode, output } = await buildRoute(
              '/client-hook-abort-reasons/instant-false/use-pathname-suspense/[id]'
            )

            expect(output).not.toContain('Error occurred prerendering page')
            expect(exitCode).toBe(0)
          })
        }
      })
    })
  })
}
