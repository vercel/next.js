import { setupChunkingTest } from './turbopack-chunking.util'

// `experimental.turbopackChunking` only affects Turbopack production builds, so
// this suite is Turbopack-only. Webpack uses a different chunker and ignores it.
;(process.env.IS_TURBOPACK_TEST ? describe : describe.skip)(
  'experimental.turbopackChunking',
  () => {
    const { build, buildWith } = setupChunkingTest()

    it('warns about and adjusts inconsistent chunk size limits', async () => {
      // `maxChunkSize` is smaller than 3 times `minChunkSize` (10 KB), and smaller than
      // `maxMergeChunkSize`.
      const { cliOutput, clientChunks } = await buildWith({
        minChunkSize: 10_000,
        maxMergeChunkSize: 100_000,
        maxChunkSize: 20_000,
      })
      expect(cliOutput).toContain(
        'Inconsistent chunk size limits for client chunks were adjusted'
      )
      expect(cliOutput).toContain(
        '`experimental.turbopackChunking.maxChunkSize` (20000) was increased to 30000'
      )
      expect(cliOutput).toContain(
        '`experimental.turbopackChunking.maxMergeChunkSize` (100000) was decreased to 30000'
      )
      expect(clientChunks.length).toBeGreaterThan(0)
    })

    it.each([100_000, 0])(
      'normalizes configured server size thresholds with maxMergeServerChunkSize=%s',
      async (maxMergeServerChunkSize) => {
        const { cliOutput, serverChunks } = await buildWith({
          minServerChunkSize: 10_000,
          maxMergeServerChunkSize,
          maxServerChunkSize: 20_000,
        })
        expect(cliOutput).toContain(
          'Inconsistent chunk size limits for server chunks were adjusted'
        )
        expect(cliOutput).toContain(
          '`experimental.turbopackChunking.maxServerChunkSize` (20000) was increased to 30000'
        )
        expect(cliOutput).toContain(
          '3 times `experimental.turbopackChunking.minServerChunkSize` of 10000'
        )
        expect(cliOutput).toContain(
          `\`experimental.turbopackChunking.maxMergeServerChunkSize\` (${maxMergeServerChunkSize || 'unlimited'}) was decreased to 30000`
        )
        expect(cliOutput).not.toContain(
          'Inconsistent chunk size limits for client chunks'
        )
        expect(serverChunks.length).toBeGreaterThan(0)
      }
    )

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

    it('normalizes explicit maxima against minified default minimums', async () => {
      const cliOutput = await build({
        maxChunkSize: 50_000,
        maxServerChunkSize: 4_000,
      })
      expect(cliOutput).toContain(
        '`experimental.turbopackChunking.maxChunkSize` (50000) was increased to 60000'
      )
      expect(cliOutput).toContain(
        '3 times `experimental.turbopackChunking.minChunkSize` of 20000'
      )
      expect(cliOutput).toContain(
        '`experimental.turbopackChunking.maxServerChunkSize` (4000) was increased to 4800'
      )
      expect(cliOutput).toContain(
        '3 times `experimental.turbopackChunking.minServerChunkSize` of 1600'
      )
    })

    it('warns when an enabled maxChunkSize limits an unlimited maxMergeChunkSize', async () => {
      const { cliOutput } = await buildWith({
        minChunkSize: 0,
        maxChunkCountPerGroup: 0,
        maxMergeChunkSize: 0,
        maxChunkSize: 20_000,
      })
      expect(cliOutput).toContain(
        '`experimental.turbopackChunking.maxMergeChunkSize` (unlimited) was decreased to 20000'
      )
    })
  }
)
