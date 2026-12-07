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

      it('codeHash changes when dependencies referenced by new URL(), import(), and new Worker() inside use cache scopes change', async () => {
        const dependencies = [
          {
            route: 'use-cache-url',
            file: 'asset.txt',
            content: 'asset-v2\n',
          },
          {
            route: 'use-cache-import',
            file: 'dependency.ts',
            content: "export const value = 'import-v2'\n",
          },
          {
            route: 'use-cache-worker',
            file: 'worker.ts',
            content: "console.log('worker-v2')\n",
          },
          {
            route: 'use-cache-node-worker',
            file: 'worker.ts',
            content:
              "import { parentPort } from 'node:worker_threads'\nparentPort.postMessage('node-worker-v2')\n",
          },
        ]
        const pages = dependencies.map(({ route }) => `app/${route}/page`)
        expect((await next.build()).exitCode).toBe(0)
        const before = await getCodeHashes(next, pages)
        expect(before.map(({ page }) => page)).toEqual([...pages].sort())
        for (const entry of before) {
          expect(entry.codeHash).toEqual(expect.any(String))
        }

        const originals = await Promise.all(
          dependencies.map(({ route, file }) =>
            next.readFile(`app/${route}/${file}`)
          )
        )
        try {
          for (const { route, file, content } of dependencies) {
            await next.patchFile(`app/${route}/${file}`, content)
          }
          expect((await next.build()).exitCode).toBe(0)
          const after = await getCodeHashes(next, pages)
          expect(after.map(({ page }) => page)).toEqual(
            before.map(({ page }) => page)
          )
          for (let i = 0; i < before.length; i++) {
            expect(after[i].id).toBe(before[i].id)
            expect(after[i].codeHash).toEqual(expect.any(String))
            expect(after[i].codeHash).not.toBe(before[i].codeHash)
          }
        } finally {
          for (const [i, { route, file }] of dependencies.entries()) {
            await next.patchFile(`app/${route}/${file}`, originals[i])
          }
        }
      })

      it('codeHash changes when an external (node_modules) dependency changes', async () => {
        await next.build()
        const before = await getCodeHashes(next, ['app/use-cache/page'])

        await next.patchFile(
          'node_modules/external-dep/index.js',
          `export function external() {
  return 'external-v2' + process.env.EXTERNAL_ENV_VAR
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
