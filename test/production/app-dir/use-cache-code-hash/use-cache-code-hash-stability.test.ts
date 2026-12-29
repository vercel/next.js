import { nextTestSetup } from 'e2e-utils'
import { getCodeHashes } from '../use-cache-code-hash-utils'

// `durableUseCacheEntries` is only supported by by Turbopack.
;(process.env.IS_TURBOPACK_TEST ? describe : describe.skip)(
  'app-dir - use-cache-code-hash',
  () => {
    describe('invalidation', () => {
      const { next } = nextTestSetup({
        files: __dirname,
        skipStart: true,
      })

      it.each(['disabled', 'enabled'])(
        'tracks both branches when TEST_CONDITIONAL is %s at runtime',
        async (conditional) => {
          next.env.TEST_CONDITIONAL = conditional
          try {
            expect((await next.build()).exitCode).toBe(0)
            const hashes = await getCodeHashes(next, [
              'app/env-conditional/page',
            ])
            expect(hashes).toHaveLength(1)
            expect(hashes[0].runtimeEnvVarsRead).toEqual(
              expect.arrayContaining([
                'TEST_CONDITIONAL',
                'TEST_OTHER_VALUE',
                'TEST_VALUE',
              ])
            )
          } finally {
            delete next.env.TEST_CONDITIONAL
          }
        }
      )

      it('codeHash stays stable across identical rebuilds', async () => {
        await next.build()
        const first = await getCodeHashes(next)

        await next.build()
        const second = await getCodeHashes(next)

        expect(second).toEqual(first)
      })

      it('codeHash does not change when an unrelated file changes', async () => {
        await next.build()
        const before = await getCodeHashes(next, ['app/use-cache/page'])

        await next.patchFile(
          'app/use-cache/unrelated.ts',
          `export function unrelated() {
  return 'unrelated-v2'
}
`,
          async () => {
            await next.build()
            const after = await getCodeHashes(next, ['app/use-cache/page'])

            expect(after).toEqual(before)
          }
        )
      })

      it('codeHash does not change when a client file changes', async () => {
        await next.build()
        const before = await getCodeHashes(next, ['app/use-cache-client/page'])

        await next.patchFile(
          'app/use-cache-client/data.ts',
          `export function data() {
  return 'data-v2'
}
`,
          async () => {
            await next.build()
            const after = await getCodeHashes(next, [
              'app/use-cache-client/page',
            ])

            expect(after).toEqual(before)
          }
        )
      })
    })
  }
)
