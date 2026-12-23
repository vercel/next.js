import { nextTestSetup } from 'e2e-utils'
import path from 'path'
import { cacheComponentsEnabled, getPreambleOutput } from './test-utils'

describe('build-output-prerender', () => {
  describe('without a next config file', () => {
    describe('with --debug-prerender', () => {
      const { next, isTurbopack, isRspack } = nextTestSetup({
        files: path.join(__dirname, 'fixtures/without-config-file'),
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
             ✓ Running next.config took N
             - Cache Components enabled
             - Experiments (use with caution):
               ✓ allowDevelopmentBuild (enabled by \`--debug-prerender\`)
               ⨯ prerenderEarlyExit (disabled by \`--debug-prerender\`)
               ✓ serverComponentsHmrCancellation (enabled by \`__NEXT_EXPERIMENTAL_SERVER_COMPONENTS_HMR_CANCELLATION\`)
               ✓ serverSourceMaps (enabled by \`--debug-prerender\`)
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
             ✓ Running next.config took N
             - Cache Components enabled
             - Experiments (use with caution):
               ✓ allowDevelopmentBuild (enabled by \`--debug-prerender\`)
               ⨯ prerenderEarlyExit (disabled by \`--debug-prerender\`)
               ⨯ serverMinification (disabled by \`--debug-prerender\`)
               ✓ serverSourceMaps (enabled by \`--debug-prerender\`)"
            `)
          } else {
            expect(getPreambleOutput(next.cliOutput)).toMatchInlineSnapshot(`
             "⚠ Prerendering is running in debug mode with NODE_ENV='development'. This will affect performance and should not be used for production.
             ▲ Next.js x.y.z (webpack)
             ⚠ \`cacheComponents\` is enabled without a corresponding \`partialPrefetching\` option. Set \`partialPrefetching\` to either \`true\` or \`false\`.

             The only reason to set \`partialPrefetching\` to \`false\` is if you're migrating an older Cache Components app. The initial release of Cache Components did not include Partial Prefetching. New projects should enable both Cache Components and Partial Prefetching.

             Both Cache Components and Partial Prefetching will be enabled everywhere in the next major release, and the old configurations will be removed.

             Learn more: https://nextjs.org/docs/app/guides/adopting-partial-prefetching
             ✓ Running next.config took N
             - Cache Components enabled
             - Experiments (use with caution):
               ✓ allowDevelopmentBuild (enabled by \`--debug-prerender\`)
               ⨯ prerenderEarlyExit (disabled by \`--debug-prerender\`)
               ⨯ serverMinification (disabled by \`--debug-prerender\`)
               ✓ serverSourceMaps (enabled by \`--debug-prerender\`)"
            `)
          }
        } else {
          if (isTurbopack) {
            expect(getPreambleOutput(next.cliOutput)).toMatchInlineSnapshot(`
             "⚠ Prerendering is running in debug mode with NODE_ENV='development'. This will affect performance and should not be used for production.
             ▲ Next.js x.y.z (Turbopack)
             ✓ Running next.config took N
             - Experiments (use with caution):
               ✓ allowDevelopmentBuild (enabled by \`--debug-prerender\`)
               ⨯ prerenderEarlyExit (disabled by \`--debug-prerender\`)
               ✓ serverSourceMaps (enabled by \`--debug-prerender\`)
               ✓ strictRouteTypes (enabled by \`__NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES\`)
               ⨯ turbopackMinify (disabled by \`--debug-prerender\`)"
            `)
          } else if (isRspack) {
            expect(getPreambleOutput(next.cliOutput)).toMatchInlineSnapshot(`
             "⚠ Prerendering is running in debug mode with NODE_ENV='development'. This will affect performance and should not be used for production.
             ▲ Next.js x.y.z (Rspack)
             ✓ Running next.config took N
             - Experiments (use with caution):
               ✓ allowDevelopmentBuild (enabled by \`--debug-prerender\`)
               ⨯ prerenderEarlyExit (disabled by \`--debug-prerender\`)
               ⨯ serverMinification (disabled by \`--debug-prerender\`)
               ✓ serverSourceMaps (enabled by \`--debug-prerender\`)"
            `)
          } else {
            expect(getPreambleOutput(next.cliOutput)).toMatchInlineSnapshot(`
             "⚠ Prerendering is running in debug mode with NODE_ENV='development'. This will affect performance and should not be used for production.
             ▲ Next.js x.y.z (webpack)
             ✓ Running next.config took N
             - Experiments (use with caution):
               ✓ allowDevelopmentBuild (enabled by \`--debug-prerender\`)
               ⨯ prerenderEarlyExit (disabled by \`--debug-prerender\`)
               ⨯ serverMinification (disabled by \`--debug-prerender\`)
               ✓ serverSourceMaps (enabled by \`--debug-prerender\`)
               ✓ strictRouteTypes (enabled by \`__NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES\`)"
            `)
          }
        }
      })
    })
  })
})
