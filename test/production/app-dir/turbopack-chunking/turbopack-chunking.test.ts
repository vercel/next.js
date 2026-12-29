import {
  mergeAll,
  mergeAllWithMaxChunkSize,
  mergeAllWithMaxServerChunkSize,
  serverMergeAll,
  setupChunkingTest,
} from './turbopack-chunking.util'

// `experimental.turbopackChunking` only affects Turbopack production builds, so
// this suite is Turbopack-only. Webpack uses a different chunker and ignores it.
;(process.env.IS_TURBOPACK_TEST ? describe : describe.skip)(
  'experimental.turbopackChunking',
  () => {
    const { build, buildWith, listServerChunks } = setupChunkingTest()

    // Disable merging entirely, so every chunk group emits its own chunks.
    // `maxChunkSize` is disabled, since a maximum would also limit the unlimited
    // `maxMergeChunkSize`.
    const noMerge = {
      minChunkSize: 0,
      maxChunkCountPerGroup: 0,
      maxMergeChunkSize: 0,
      maxChunkSize: 0,
    }

    type BuildOutput = Awaited<ReturnType<typeof buildWith>>
    let mergeAllOutput: BuildOutput
    let noMergeOutput: BuildOutput
    let mergeAllWithComponentChunksOutput: BuildOutput
    let mergeAllWithMaxChunkSizeOutput: BuildOutput
    let mergeAllWithMaxServerChunkSizeOutput: BuildOutput

    beforeAll(async () => {
      mergeAllOutput = await buildWith(mergeAll)
      noMergeOutput = await buildWith(noMerge)
      mergeAllWithComponentChunksOutput = await buildWith({
        ...mergeAll,
        generateComponentChunks: true,
        minComponentChunkSize: 0,
      })
      mergeAllWithMaxChunkSizeOutput = await buildWith(mergeAllWithMaxChunkSize)
      mergeAllWithMaxServerChunkSizeOutput = await buildWith(
        mergeAllWithMaxServerChunkSize
      )
    })

    it('changes the client chunk output based on the size thresholds', () => {
      // Disabling merging produces strictly more client chunks than merging
      // everything, proving the size thresholds are wired through.
      expect(noMergeOutput.clientChunks.length).toBeGreaterThan(
        mergeAllOutput.clientChunks.length
      )
    })

    describe('server size thresholds', () => {
      let serverMergeAllChunks: string[]

      beforeAll(async () => {
        await build(serverMergeAll)
        serverMergeAllChunks = await listServerChunks()
      })

      // Each comparison changes a single option relative to `serverMergeAll`,
      // so it proves that specific option reaches the Node.js server chunking
      // context.
      describe('minServerChunkSize', () => {
        let chunks: string[]

        beforeAll(async () => {
          // A minimum of `0` disables merging entirely.
          await build({ ...serverMergeAll, minServerChunkSize: 0 })
          chunks = await listServerChunks()
        })

        it('changes the Node.js server chunk output', () => {
          expect(chunks.length).toBeGreaterThan(serverMergeAllChunks.length)
        })
      })

      describe('maxMergeServerChunkSize', () => {
        let chunks: string[]

        beforeAll(async () => {
          // Every chunk is bigger than 1 byte, so none of them can be merged.
          await build({ ...serverMergeAll, maxMergeServerChunkSize: 1 })
          chunks = await listServerChunks()
        })

        it('changes the Node.js server chunk output', () => {
          expect(chunks.length).toBeGreaterThan(serverMergeAllChunks.length)
        })
      })
    })

    it('emits additional component chunks when generateComponentChunks is enabled', () => {
      // With the same merge settings, enabling component chunks emits extra
      // per-component chunks alongside the merged chunks.
      expect(
        mergeAllWithComponentChunksOutput.clientChunks.length
      ).toBeGreaterThan(mergeAllOutput.clientChunks.length)
    })

    it('splits client chunks bigger than maxChunkSize', () => {
      // With smaller merge and size limits, Turbopack emits more, smaller client chunks.
      expect(
        mergeAllWithMaxChunkSizeOutput.clientChunks.length
      ).toBeGreaterThan(mergeAllOutput.clientChunks.length)
      // maxChunkSize only applies to client chunks.
      expect(mergeAllWithMaxChunkSizeOutput.serverChunks).toEqual(
        mergeAllOutput.serverChunks
      )
    })

    it('splits server chunks bigger than maxServerChunkSize', () => {
      expect(
        mergeAllWithMaxServerChunkSizeOutput.serverChunks.length
      ).toBeGreaterThan(mergeAllOutput.serverChunks.length)
      // maxServerChunkSize only applies to server chunks.
      expect(mergeAllWithMaxServerChunkSizeOutput.clientChunks).toEqual(
        mergeAllOutput.clientChunks
      )
    })

    it('does not warn about consistent chunk size limits', () => {
      for (const output of [
        mergeAllOutput,
        noMergeOutput,
        mergeAllWithMaxChunkSizeOutput,
        mergeAllWithMaxServerChunkSizeOutput,
      ]) {
        expect(output.cliOutput).not.toContain('Inconsistent chunk size limits')
      }
    })
  }
)
