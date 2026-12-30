import { nextTestSetup } from 'e2e-utils'
import path from 'path'
import {
  cacheComponentsEnabled,
  getPreambleOutput,
  getPrerenderOutput,
} from './test-utils'

describe('build-output-prerender', () => {
  describe('with a next config file', () => {
    describe('with --debug-prerender', () => {
      const { next, isTurbopack, isRspack } = nextTestSetup({
        files: path.join(__dirname, 'fixtures/with-config-file'),
        skipStart: true,
        buildArgs: ['--debug-prerender'],
      })

      beforeAll(() => next.build())

      it('prints a warning and the customized experimental flags', async () => {
        if (cacheComponentsEnabled) {
          if (isTurbopack) {
            expect(getPreambleOutput(next.cliOutput)).toMatchInlineSnapshot(`
             "⚠ Prerendering is running in debug mode with NODE_ENV='development'. This will affect performance and should not be used for production.
             ▲ Next.js x.y.z (Turbopack)
             ⚠ \`cacheComponents\` is enabled without a corresponding \`partialPrefetching\` option. Set \`partialPrefetching\` to either \`true\` or \`false\`.

             The only reason to set \`partialPrefetching\` to \`false\` is if you're migrating an older Cache Components app. The initial release of Cache Components did not include Partial Prefetching. New projects should enable both Cache Components and Partial Prefetching.

             Both Cache Components and Partial Prefetching will be enabled everywhere in the next major release, and the old configurations will be removed.

             Learn more: https://nextjs.org/docs/app/guides/adopting-partial-prefetching
             ✓ Running next.config.js took N
             - Cache Components enabled
             - Experiments (use with caution):
               ✓ allowDevelopmentBuild (enabled by \`--debug-prerender\`)
               ⨯ prerenderEarlyExit (disabled by \`--debug-prerender\`)
               ✓ serverComponentsHmrCancellation (enabled by \`__NEXT_EXPERIMENTAL_SERVER_COMPONENTS_HMR_CANCELLATION\`)
               ✓ serverSourceMaps (enabled by \`--debug-prerender\`)
               · staticGenerationMaxConcurrency: 1
               ⨯ turbopackMinify (disabled by \`--debug-prerender\`)"
            `)
          } else if (isRspack) {
            expect(getPreambleOutput(next.cliOutput)).toMatchInlineSnapshot(`
             "⚠ Prerendering is running in debug mode with NODE_ENV='development'. This will affect performance and should not be used for production.
             ▲ Next.js x.y.z (Rspack)
             ⚠ \`cacheComponents\` is enabled without a corresponding \`partialPrefetching\` option. Set \`partialPrefetching\` to either \`true\` or \`false\`.

             The only reason to set \`partialPrefetching\` to \`false\` is if you're migrating an older Cache Components app. The initial release of Cache Components did not include Partial Prefetching. New projects should enable both Cache Components and Partial Prefetching.

             Both Cache Components and Partial Prefetching will be enabled everywhere in the next major release, and the old configurations will be removed.

             Learn more: https://nextjs.org/docs/app/guides/adopting-partial-prefetching
             ✓ Running next.config.js took N
             - Cache Components enabled
             - Experiments (use with caution):
               ✓ allowDevelopmentBuild (enabled by \`--debug-prerender\`)
               ⨯ prerenderEarlyExit (disabled by \`--debug-prerender\`)
               ⨯ serverMinification (disabled by \`--debug-prerender\`)
               ✓ serverSourceMaps (enabled by \`--debug-prerender\`)
               · staticGenerationMaxConcurrency: 1"
            `)
          } else {
            expect(getPreambleOutput(next.cliOutput)).toMatchInlineSnapshot(`
             "⚠ Prerendering is running in debug mode with NODE_ENV='development'. This will affect performance and should not be used for production.
             ▲ Next.js x.y.z (webpack)
             ⚠ \`cacheComponents\` is enabled without a corresponding \`partialPrefetching\` option. Set \`partialPrefetching\` to either \`true\` or \`false\`.

             The only reason to set \`partialPrefetching\` to \`false\` is if you're migrating an older Cache Components app. The initial release of Cache Components did not include Partial Prefetching. New projects should enable both Cache Components and Partial Prefetching.

             Both Cache Components and Partial Prefetching will be enabled everywhere in the next major release, and the old configurations will be removed.

             Learn more: https://nextjs.org/docs/app/guides/adopting-partial-prefetching
             ✓ Running next.config.js took N
             - Cache Components enabled
             - Experiments (use with caution):
               ✓ allowDevelopmentBuild (enabled by \`--debug-prerender\`)
               ⨯ prerenderEarlyExit (disabled by \`--debug-prerender\`)
               ⨯ serverMinification (disabled by \`--debug-prerender\`)
               ✓ serverSourceMaps (enabled by \`--debug-prerender\`)
               · staticGenerationMaxConcurrency: 1"
            `)
          }
        } else {
          if (isTurbopack) {
            expect(getPreambleOutput(next.cliOutput)).toMatchInlineSnapshot(`
             "⚠ Prerendering is running in debug mode with NODE_ENV='development'. This will affect performance and should not be used for production.
             ▲ Next.js x.y.z (Turbopack)
             ⚠ \`cacheComponents\` is enabled without a corresponding \`partialPrefetching\` option. Set \`partialPrefetching\` to either \`true\` or \`false\`.

             The only reason to set \`partialPrefetching\` to \`false\` is if you're migrating an older Cache Components app. The initial release of Cache Components did not include Partial Prefetching. New projects should enable both Cache Components and Partial Prefetching.

             Both Cache Components and Partial Prefetching will be enabled everywhere in the next major release, and the old configurations will be removed.

             Learn more: https://nextjs.org/docs/app/guides/adopting-partial-prefetching
             ✓ Running next.config.js took N
             - Cache Components enabled
             - Experiments (use with caution):
               ✓ allowDevelopmentBuild (enabled by \`--debug-prerender\`)
               ⨯ prerenderEarlyExit (disabled by \`--debug-prerender\`)
               ✓ serverSourceMaps (enabled by \`--debug-prerender\`)
               · staticGenerationMaxConcurrency: 1
               ✓ strictRouteTypes (enabled by \`__NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES\`)
               ⨯ turbopackMinify (disabled by \`--debug-prerender\`)"
            `)
          } else if (isRspack) {
            expect(getPreambleOutput(next.cliOutput)).toMatchInlineSnapshot(`
             "⚠ Prerendering is running in debug mode with NODE_ENV='development'. This will affect performance and should not be used for production.
             ▲ Next.js x.y.z (Rspack)
             ⚠ \`cacheComponents\` is enabled without a corresponding \`partialPrefetching\` option. Set \`partialPrefetching\` to either \`true\` or \`false\`.

             The only reason to set \`partialPrefetching\` to \`false\` is if you're migrating an older Cache Components app. The initial release of Cache Components did not include Partial Prefetching. New projects should enable both Cache Components and Partial Prefetching.

             Both Cache Components and Partial Prefetching will be enabled everywhere in the next major release, and the old configurations will be removed.

             Learn more: https://nextjs.org/docs/app/guides/adopting-partial-prefetching
             ✓ Running next.config.js took N
             - Cache Components enabled
             - Experiments (use with caution):
               ✓ allowDevelopmentBuild (enabled by \`--debug-prerender\`)
               ⨯ prerenderEarlyExit (disabled by \`--debug-prerender\`)
               ⨯ serverMinification (disabled by \`--debug-prerender\`)
               ✓ serverSourceMaps (enabled by \`--debug-prerender\`)
               · staticGenerationMaxConcurrency: 1"
            `)
          } else {
            expect(getPreambleOutput(next.cliOutput)).toMatchInlineSnapshot(`
             "⚠ Prerendering is running in debug mode with NODE_ENV='development'. This will affect performance and should not be used for production.
             ▲ Next.js x.y.z (webpack)
             ⚠ \`cacheComponents\` is enabled without a corresponding \`partialPrefetching\` option. Set \`partialPrefetching\` to either \`true\` or \`false\`.

             The only reason to set \`partialPrefetching\` to \`false\` is if you're migrating an older Cache Components app. The initial release of Cache Components did not include Partial Prefetching. New projects should enable both Cache Components and Partial Prefetching.

             Both Cache Components and Partial Prefetching will be enabled everywhere in the next major release, and the old configurations will be removed.

             Learn more: https://nextjs.org/docs/app/guides/adopting-partial-prefetching
             ✓ Running next.config.js took N
             - Cache Components enabled
             - Experiments (use with caution):
               ✓ allowDevelopmentBuild (enabled by \`--debug-prerender\`)
               ⨯ prerenderEarlyExit (disabled by \`--debug-prerender\`)
               ⨯ serverMinification (disabled by \`--debug-prerender\`)
               ✓ serverSourceMaps (enabled by \`--debug-prerender\`)
               · staticGenerationMaxConcurrency: 1
               ✓ strictRouteTypes (enabled by \`__NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES\`)"
            `)
          }
        }
      })

      it('shows all prerender errors with readable stacks and code frames', async () => {
        if (isTurbopack) {
          expect(getPrerenderOutput(next.cliOutput)).toMatchInlineSnapshot(`
           "Error: Route "/client": Next.js encountered the unstable value \`new Date()\` in a Client Component.

           This value would be evaluated during the prerender, instead of recomputed on each visit.

           Ways to fix this:
             - [stream] Wrap the Client Component in \`<Suspense fallback={...}>\`
             - [defer] Move the read into a \`useEffect\` or event handler
             - [measure] If the value is for telemetry, use a timing API such as \`performance.now()\`

           Learn more: https://nextjs.org/docs/messages/blocking-prerender-current-time-client
               at Page (app/client/page.tsx:4:28)
             2 |
             3 | export default function Page() {
           > 4 |   return <p>Current time: {new Date().toISOString()}</p>
               |                            ^
             5 | }
             6 |
           To debug the issue, start the app in development mode by running \`next dev\`, then open "/client" in your browser to investigate the error.
           Error occurred prerendering page "/client". Read more: https://nextjs.org/docs/messages/prerender-error
           Error: Route "/server": Next.js encountered the unstable value \`Math.random()\` while prerendering.

           This value can change between renders, so it must be either prerendered or computed later.

           Ways to fix this:
             - [dynamic] Render at request time by calling \`await io()\` before this read inside a parent \`<Suspense>\` boundary
             - [cache] Prerender and cache the value with \`"use cache"\`
             - [client] Move the read into a Client Component and wrap it in a parent \`<Suspense>\` boundary

           Learn more: https://nextjs.org/docs/messages/blocking-prerender-random
               at Page (app/server/page.tsx:13:27)
               at Page (<anonymous>)
             11 |   await cachedDelay()
             12 |
           > 13 |   return <p>Random: {Math.random()}</p>
                |                           ^
             14 | }
             15 |
           To debug the issue, start the app in development mode by running \`next dev\`, then open "/server" in your browser to investigate the error.
           Error occurred prerendering page "/server". Read more: https://nextjs.org/docs/messages/prerender-error

           > Export encountered errors on 2 paths:
           	/client/page: /client
           	/server/page: /server"
          `)
        } else {
          // TODO(veil): Bundler protocols should not appear in stackframes.
          expect(getPrerenderOutput(next.cliOutput)).toMatchInlineSnapshot(`
           "Error: Route "/client": Next.js encountered the unstable value \`new Date()\` in a Client Component.

           This value would be evaluated during the prerender, instead of recomputed on each visit.

           Ways to fix this:
             - [stream] Wrap the Client Component in \`<Suspense fallback={...}>\`
             - [defer] Move the read into a \`useEffect\` or event handler
             - [measure] If the value is for telemetry, use a timing API such as \`performance.now()\`

           Learn more: https://nextjs.org/docs/messages/blocking-prerender-current-time-client
               at Page (webpack:///app/client/page.tsx:4:28)
               at ClientPageRoot (webpack:///src/client/components/client-page.tsx:56:10)
             2 |
             3 | export default function Page() {
           > 4 |   return <p>Current time: {new Date().toISOString()}</p>
               |                            ^
             5 | }
             6 |
           To debug the issue, start the app in development mode by running \`next dev\`, then open "/client" in your browser to investigate the error.
           Error occurred prerendering page "/client". Read more: https://nextjs.org/docs/messages/prerender-error
           Error: Route "/server": Next.js encountered the unstable value \`Math.random()\` while prerendering.

           This value can change between renders, so it must be either prerendered or computed later.

           Ways to fix this:
             - [dynamic] Render at request time by calling \`await io()\` before this read inside a parent \`<Suspense>\` boundary
             - [cache] Prerender and cache the value with \`"use cache"\`
             - [client] Move the read into a Client Component and wrap it in a parent \`<Suspense>\` boundary

           Learn more: https://nextjs.org/docs/messages/blocking-prerender-random
               at Page (webpack:///app/server/page.tsx:13:27)
               at Page (<anonymous>)
             11 |   await cachedDelay()
             12 |
           > 13 |   return <p>Random: {Math.random()}</p>
                |                           ^
             14 | }
             15 |
           To debug the issue, start the app in development mode by running \`next dev\`, then open "/server" in your browser to investigate the error.
           Error occurred prerendering page "/server". Read more: https://nextjs.org/docs/messages/prerender-error

           > Export encountered errors on 2 paths:
           	/client/page: /client
           	/server/page: /server"
          `)
        }
      })
    })
  })
})
