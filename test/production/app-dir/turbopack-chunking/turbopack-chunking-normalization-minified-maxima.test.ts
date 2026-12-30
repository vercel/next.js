import { setupChunkingTest } from './turbopack-chunking.util'

// `experimental.turbopackChunking` only affects Turbopack production builds, so
// this suite is Turbopack-only. Webpack uses a different chunker and ignores it.
;(process.env.IS_TURBOPACK_TEST ? describe : describe.skip)(
  'experimental.turbopackChunking',
  () => {
    const { build } = setupChunkingTest()

    it.each([
      ['unset', undefined, undefined],
      ['explicit original defaults', 1_000_000, 10_000_000],
      ['disabled', 0, 0],
    ])(
      'scales only unset maxima for minified builds (%s)',
      async (_, maxChunkSize, maxServerChunkSize) => {
        const cliOutput = await build({
          minChunkSize: 0,
          maxMergeChunkSize: 1_000_000,
          maxMergeServerChunkSize: 10_000_000,
          maxChunkSize,
          maxServerChunkSize,
        })
        if (maxChunkSize === undefined) {
          expect(cliOutput).toContain(
            '`experimental.turbopackChunking.maxMergeChunkSize` (1000000) was decreased to 400000'
          )
          expect(cliOutput).toContain(
            '`experimental.turbopackChunking.maxMergeServerChunkSize` (10000000) was decreased to 4000000'
          )
        } else {
          expect(cliOutput).not.toContain('Inconsistent chunk size limits')
        }
      }
    )
  }
)
