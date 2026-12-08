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
