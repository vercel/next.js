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

      it("changes when the action's own code changes", async () => {
        await next.build()
        const before = await getCodeHashes(next, ['app/use-cache/page'])

        await next.patchFile(
          'app/use-cache/logic.tsx',
          `import { foo } from './foo'
import { external } from 'external-dep'

export async function logic() {
  'use cache'
  return \`\${foo()}:\${external()}:\${process.env.BUNDLED_NON_INLINED_ENVVAR}\` + ":other"
}
`,
          async () => {
            await next.build()
            const after = await getCodeHashes(next, ['app/use-cache/page'])

            // Same set of actions, but the hash for the changed action differs.
            expect(Object.keys(after)).toEqual(Object.keys(before))
            expect(after).not.toEqual(before)
          }
        )
      })

      it('codeHash changes when an imported dependency changes', async () => {
        await next.build()
        const before = await getCodeHashes(next, ['app/use-cache/page'])

        await next.patchFile(
          'app/use-cache/foo.tsx',
          `export function foo() {
  return "foo-v2"
}
`,
          async () => {
            await next.build()
            const after = await getCodeHashes(next, ['app/use-cache/page'])

            expect(Object.keys(after)).toEqual(Object.keys(before))
            expect(after).not.toEqual(before)
          }
        )
      })
    })
  }
)
