import { nextTestSetup } from 'e2e-utils'
import path from 'path'
import {
  cacheComponentsEnabled,
  getPreambleOutput,
  getPrerenderOutput,
} from './test-utils'

describe('build-output-prerender', () => {
  describe('with a next config file', () => {
    describe('without --debug-prerender', () => {
      const { next, isTurbopack, isRspack } = nextTestSetup({
        files: path.join(__dirname, 'fixtures/with-config-file'),
        skipStart: true,
      })

      beforeAll(() => next.build())

      it('prints only the user-selected experimental flags (and the ones enabled via env variable)', async () => {
        if (cacheComponentsEnabled) {
          if (isTurbopack) {
            expect(getPreambleOutput(next.cliOutput)).toMatchInlineSnapshot(`
             "▲ Next.js x.y.z (Turbopack)
             ⚠ \`cacheComponents\` is enabled without a corresponding \`partialPrefetching\` option. Set \`partialPrefetching\` to either \`true\` or \`false\`.

             The only reason to set \`partialPrefetching\` to \`false\` is if you're migrating an older Cache Components app. The initial release of Cache Components did not include Partial Prefetching. New projects should enable both Cache Components and Partial Prefetching.

             Both Cache Components and Partial Prefetching will be enabled everywhere in the next major release, and the old configurations will be removed.

             Learn more: https://nextjs.org/docs/app/guides/adopting-partial-prefetching
             ✓ Running next.config.js took N
             - Cache Components enabled
             - Experiments (use with caution):
               ✓ serverComponentsHmrCancellation (enabled by \`__NEXT_EXPERIMENTAL_SERVER_COMPONENTS_HMR_CANCELLATION\`)
               · staticGenerationMaxConcurrency: 1"
            `)
          } else if (isRspack) {
            expect(getPreambleOutput(next.cliOutput)).toMatchInlineSnapshot(`
             "▲ Next.js x.y.z (Rspack)
             ⚠ \`cacheComponents\` is enabled without a corresponding \`partialPrefetching\` option. Set \`partialPrefetching\` to either \`true\` or \`false\`.

             The only reason to set \`partialPrefetching\` to \`false\` is if you're migrating an older Cache Components app. The initial release of Cache Components did not include Partial Prefetching. New projects should enable both Cache Components and Partial Prefetching.

             Both Cache Components and Partial Prefetching will be enabled everywhere in the next major release, and the old configurations will be removed.

             Learn more: https://nextjs.org/docs/app/guides/adopting-partial-prefetching
             ✓ Running next.config.js took N
             - Cache Components enabled
             - Experiments (use with caution):
               · staticGenerationMaxConcurrency: 1"
            `)
          } else {
            expect(getPreambleOutput(next.cliOutput)).toMatchInlineSnapshot(`
             "▲ Next.js x.y.z (webpack)
             ⚠ \`cacheComponents\` is enabled without a corresponding \`partialPrefetching\` option. Set \`partialPrefetching\` to either \`true\` or \`false\`.

             The only reason to set \`partialPrefetching\` to \`false\` is if you're migrating an older Cache Components app. The initial release of Cache Components did not include Partial Prefetching. New projects should enable both Cache Components and Partial Prefetching.

             Both Cache Components and Partial Prefetching will be enabled everywhere in the next major release, and the old configurations will be removed.

             Learn more: https://nextjs.org/docs/app/guides/adopting-partial-prefetching
             ✓ Running next.config.js took N
             - Cache Components enabled
             - Experiments (use with caution):
               · staticGenerationMaxConcurrency: 1"
            `)
          }
        } else {
          if (isTurbopack) {
            expect(getPreambleOutput(next.cliOutput)).toMatchInlineSnapshot(`
             "▲ Next.js x.y.z (Turbopack)
             ⚠ \`cacheComponents\` is enabled without a corresponding \`partialPrefetching\` option. Set \`partialPrefetching\` to either \`true\` or \`false\`.

             The only reason to set \`partialPrefetching\` to \`false\` is if you're migrating an older Cache Components app. The initial release of Cache Components did not include Partial Prefetching. New projects should enable both Cache Components and Partial Prefetching.

             Both Cache Components and Partial Prefetching will be enabled everywhere in the next major release, and the old configurations will be removed.

             Learn more: https://nextjs.org/docs/app/guides/adopting-partial-prefetching
             ✓ Running next.config.js took N
             - Cache Components enabled
             - Experiments (use with caution):
               · staticGenerationMaxConcurrency: 1
               ✓ strictRouteTypes (enabled by \`__NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES\`)"
            `)
          } else if (isRspack) {
            expect(getPreambleOutput(next.cliOutput)).toMatchInlineSnapshot(`
             "▲ Next.js x.y.z (Rspack)
             ⚠ \`cacheComponents\` is enabled without a corresponding \`partialPrefetching\` option. Set \`partialPrefetching\` to either \`true\` or \`false\`.

             The only reason to set \`partialPrefetching\` to \`false\` is if you're migrating an older Cache Components app. The initial release of Cache Components did not include Partial Prefetching. New projects should enable both Cache Components and Partial Prefetching.

             Both Cache Components and Partial Prefetching will be enabled everywhere in the next major release, and the old configurations will be removed.

             Learn more: https://nextjs.org/docs/app/guides/adopting-partial-prefetching
             ✓ Running next.config.js took N
             - Cache Components enabled
             - Experiments (use with caution):
               · staticGenerationMaxConcurrency: 1"
            `)
          } else {
            expect(getPreambleOutput(next.cliOutput)).toMatchInlineSnapshot(`
             "▲ Next.js x.y.z (webpack)
             ⚠ \`cacheComponents\` is enabled without a corresponding \`partialPrefetching\` option. Set \`partialPrefetching\` to either \`true\` or \`false\`.

             The only reason to set \`partialPrefetching\` to \`false\` is if you're migrating an older Cache Components app. The initial release of Cache Components did not include Partial Prefetching. New projects should enable both Cache Components and Partial Prefetching.

             Both Cache Components and Partial Prefetching will be enabled everywhere in the next major release, and the old configurations will be removed.

             Learn more: https://nextjs.org/docs/app/guides/adopting-partial-prefetching
             ✓ Running next.config.js took N
             - Cache Components enabled
             - Experiments (use with caution):
               · staticGenerationMaxConcurrency: 1
               ✓ strictRouteTypes (enabled by \`__NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES\`)"
            `)
          }
        }
      })

      it('shows only a single prerender error with a mangled stack', async () => {
        if (isTurbopack) {
          // TODO(veil): Why is the location incomplete unless we enable --no-mangling?
          expect(getPrerenderOutput(next.cliOutput)).toMatchInlineSnapshot(`
           "Error: Route "/client": Next.js encountered the unstable value \`new Date()\` in a Client Component.

           This value would be evaluated during the prerender, instead of recomputed on each visit.

           Ways to fix this:
             - [stream] Wrap the Client Component in \`<Suspense fallback={...}>\`
             - [defer] Move the read into a \`useEffect\` or event handler
             - [measure] If the value is for telemetry, use a timing API such as \`performance.now()\`

           Learn more: https://nextjs.org/docs/messages/blocking-prerender-current-time-client
               at <unknown> (app/client/page.tsx:4:28)
             2 |
             3 | export default function Page() {
           > 4 |   return <p>Current time: {new Date().toISOString()}</p>
               |                            ^
             5 | }
             6 |
           To get a more detailed stack trace and pinpoint the issue, try one of the following:
             - Start the app in development mode by running \`next dev\`, then open "/client" in your browser to investigate the error.
             - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
           Error occurred prerendering page "/client". Read more: https://nextjs.org/docs/messages/prerender-error
           Export encountered an error on /client/page: /client, exiting the build."
          `)
        } else {
          expect(getPrerenderOutput(next.cliOutput)).toMatchInlineSnapshot(`
           "Error: Route "/client": Next.js encountered the unstable value \`new Date()\` in a Client Component.

           This value would be evaluated during the prerender, instead of recomputed on each visit.

           Ways to fix this:
             - [stream] Wrap the Client Component in \`<Suspense fallback={...}>\`
             - [defer] Move the read into a \`useEffect\` or event handler
             - [measure] If the value is for telemetry, use a timing API such as \`performance.now()\`

           Learn more: https://nextjs.org/docs/messages/blocking-prerender-current-time-client
               at x (<next-dist-dir>)
           To get a more detailed stack trace and pinpoint the issue, try one of the following:
             - Start the app in development mode by running \`next dev\`, then open "/client" in your browser to investigate the error.
             - Rerun the production build with \`next build --debug-prerender\` to generate better stack traces.
           Error occurred prerendering page "/client". Read more: https://nextjs.org/docs/messages/prerender-error
           Export encountered an error on /client/page: /client, exiting the build."
          `)
        }
      })
    })
  })
})
