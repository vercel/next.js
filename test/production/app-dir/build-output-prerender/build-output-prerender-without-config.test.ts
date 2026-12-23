import { nextTestSetup } from 'e2e-utils'
import path from 'path'
import { gate } from 'next-test-utils'
import { cacheComponentsEnabled, getPreambleOutput } from './test-utils'

describe('build-output-prerender', () => {
  describe('without a next config file', () => {
    describe('without --debug-prerender', () => {
      const { next, isTurbopack, isRspack } = nextTestSetup({
        files: path.join(__dirname, 'fixtures/without-config-file'),
        skipStart: true,
      })

      beforeAll(() => next.build())

      it('emits the full segment only with Cache Components', async () => {
        expect(
          await next.hasFile(
            '.next/server/app/index.segments/_full.segment.rsc'
          )
        ).toBe(await gate((c) => c.cacheComponents))
      })

      it('prints no experimental flags (unless enabled via env variable)', async () => {
        if (cacheComponentsEnabled) {
          if (isTurbopack) {
            expect(getPreambleOutput(next.cliOutput)).toMatchInlineSnapshot(`
             "▲ Next.js x.y.z (Turbopack)
             ⚠ \`cacheComponents\` is enabled without a corresponding \`partialPrefetching\` option. Set \`partialPrefetching\` to either \`true\` or \`false\`.

             The only reason to set \`partialPrefetching\` to \`false\` is if you're migrating an older Cache Components app. The initial release of Cache Components did not include Partial Prefetching. New projects should enable both Cache Components and Partial Prefetching.

             Both Cache Components and Partial Prefetching will be enabled everywhere in the next major release, and the old configurations will be removed.

             Learn more: https://nextjs.org/docs/app/guides/adopting-partial-prefetching
             ✓ Running next.config took N
             - Cache Components enabled
             - Experiments (use with caution):
               ✓ serverComponentsHmrCancellation (enabled by \`__NEXT_EXPERIMENTAL_SERVER_COMPONENTS_HMR_CANCELLATION\`)"
            `)
          } else if (isRspack) {
            expect(getPreambleOutput(next.cliOutput)).toMatchInlineSnapshot(`
             "▲ Next.js x.y.z (Rspack)
             ⚠ \`cacheComponents\` is enabled without a corresponding \`partialPrefetching\` option. Set \`partialPrefetching\` to either \`true\` or \`false\`.

             The only reason to set \`partialPrefetching\` to \`false\` is if you're migrating an older Cache Components app. The initial release of Cache Components did not include Partial Prefetching. New projects should enable both Cache Components and Partial Prefetching.

             Both Cache Components and Partial Prefetching will be enabled everywhere in the next major release, and the old configurations will be removed.

             Learn more: https://nextjs.org/docs/app/guides/adopting-partial-prefetching
             ✓ Running next.config took N
             - Cache Components enabled"
            `)
          } else {
            expect(getPreambleOutput(next.cliOutput)).toMatchInlineSnapshot(`
             "▲ Next.js x.y.z (webpack)
             ⚠ \`cacheComponents\` is enabled without a corresponding \`partialPrefetching\` option. Set \`partialPrefetching\` to either \`true\` or \`false\`.

             The only reason to set \`partialPrefetching\` to \`false\` is if you're migrating an older Cache Components app. The initial release of Cache Components did not include Partial Prefetching. New projects should enable both Cache Components and Partial Prefetching.

             Both Cache Components and Partial Prefetching will be enabled everywhere in the next major release, and the old configurations will be removed.

             Learn more: https://nextjs.org/docs/app/guides/adopting-partial-prefetching
             ✓ Running next.config took N
             - Cache Components enabled"
            `)
          }
        } else {
          if (isTurbopack) {
            expect(getPreambleOutput(next.cliOutput)).toMatchInlineSnapshot(`
             "▲ Next.js x.y.z (Turbopack)
             ✓ Running next.config took N
             - Experiments (use with caution):
               ✓ strictRouteTypes (enabled by \`__NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES\`)"
            `)
          } else if (isRspack) {
            expect(getPreambleOutput(next.cliOutput)).toMatchInlineSnapshot(`
             "▲ Next.js x.y.z (Rspack)
             ✓ Running next.config took N
             - Experiments (use with caution):"
            `)
          } else {
            expect(getPreambleOutput(next.cliOutput)).toMatchInlineSnapshot(`
             "▲ Next.js x.y.z (webpack)
             ✓ Running next.config took N
             - Experiments (use with caution):
               ✓ strictRouteTypes (enabled by \`__NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES\`)"
            `)
          }
        }
      })
    })
  })
})
