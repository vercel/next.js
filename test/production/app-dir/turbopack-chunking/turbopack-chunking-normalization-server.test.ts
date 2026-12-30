import { setupChunkingTest } from './turbopack-chunking.util'

// `experimental.turbopackChunking` only affects Turbopack production builds, so
// this suite is Turbopack-only. Webpack uses a different chunker and ignores it.
;(process.env.IS_TURBOPACK_TEST ? describe : describe.skip)(
  'experimental.turbopackChunking',
  () => {
    const { buildWith } = setupChunkingTest()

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
  }
)
