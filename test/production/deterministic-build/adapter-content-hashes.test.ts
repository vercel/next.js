import { nextTestSetup } from 'e2e-utils'
import fs from 'fs/promises'
import path from 'path'
import type { AdapterOutput, NextAdapter } from 'next'

import { FILES } from './files'

// Webpack itself isn't deterministic
;(process.env.IS_TURBOPACK_TEST ? describe : describe.skip)(
  'adapter-content-hashes',
  () => {
    describe.each([
      { name: 'standard', files: FILES.standard, nodeProxy: false },
      {
        name: 'cache components',
        files: FILES.cacheComponents,
        nodeProxy: true,
      },
    ])('for $name', ({ name, files, nodeProxy }) => {
      const { next } = nextTestSetup({
        files,
        env: {
          NEXT_ADAPTER_PATH: path.join(__dirname, './my-adapter.mjs'),
        },
      })

      it('should emit server-side hashes to adapter', async () => {
        const {
          repoRoot,
          outputs,
        }: Parameters<NextAdapter['onBuildComplete']>[0] = await next.readJSON(
          'build-complete.json'
        )

        function validateOutput(output: {
          runtime?: AdapterOutput['APP_ROUTE']['runtime']
          filePath: string
          assets?: Record<string, string>
          assetsHashes?: Record<string, string>
        }) {
          try {
            expect(output).toBeDefined()

            // TODO ideally we would also provide hashes for edge functions
            if (output.runtime === 'edge') return

            const { assets, assetsHashes, filePath } = output
            expect(assets).toBeObject()
            // A native executable can contain all its dependencies and embeds.
            if (output.runtime !== 'go') expect(assets).not.toBeEmpty()
            expect(assetsHashes).toBeObject()
            for (const file in assets) {
              if (assetsHashes[file] == null) {
                throw new Error(
                  `Missing hash for file ${file} in output ${filePath}`
                )
              }
            }

            expect(filePath).toBeString()
            const entryPath = path.relative(repoRoot, filePath)
            expect(
              assetsHashes[
                output.runtime === 'go'
                  ? entryPath.replace(/\\/g, '/')
                  : entryPath
              ]
            ).toBeString()
          } catch (err) {
            console.error('Validation failed for output:', output)
            throw err
          }
        }

        outputs.pages.forEach(validateOutput)
        outputs.appPages.forEach(validateOutput)
        validateOutput(outputs.middleware)
        outputs.pagesApi.forEach(validateOutput)
        outputs.appRoutes.forEach(validateOutput)
      })

      if (nodeProxy) {
        it('Node.js proxy hashes are stable across builds', async () => {
          const {
            outputs: outputs1,
          }: Parameters<NextAdapter['onBuildComplete']>[0] =
            await next.readJSON('build-complete.json')

          await next.stop()
          // A fresh build (no `.next/cache`) generates new preview mode keys,
          // which end up in route handler manifests but must not change the
          // proxy's hashes.
          await fs.rm(path.join(next.testDir, '.next'), {
            recursive: true,
            force: true,
          })
          await next.build()

          const {
            outputs: outputs2,
          }: Parameters<NextAdapter['onBuildComplete']>[0] =
            await next.readJSON('build-complete.json')

          expect(outputs1.middleware?.runtime).toBe('nodejs')
          expect(outputs2.middleware?.runtime).toBe('nodejs')
          expect(outputs1.middleware!.assetsHashes).not.toBeEmpty()
          expect(outputs2.middleware!.assetsHashes).toEqual(
            outputs1.middleware!.assetsHashes
          )
        })
      }

      it('hashes respect NEXT_HASH_SALT', async () => {
        const {
          outputs: outputs1,
        }: Parameters<NextAdapter['onBuildComplete']>[0] = await next.readJSON(
          'build-complete.json'
        )

        await next.stop()
        next.env.NEXT_HASH_SALT = 'something-else'
        await next.build()

        const {
          outputs: outputs2,
        }: Parameters<NextAdapter['onBuildComplete']>[0] = await next.readJSON(
          'build-complete.json'
        )

        let functions1 = Object.fromEntries(
          [
            ...outputs1.pages,
            ...outputs1.pagesApi,
            ...outputs1.appPages,
            ...outputs1.appRoutes,
          ].map((output) => [output.pathname, output.assetsHashes])
        )
        let functions2 = Object.fromEntries(
          [
            ...outputs2.pages,
            ...outputs2.pagesApi,
            ...outputs2.appPages,
            ...outputs2.appRoutes,
          ].map((output) => [output.pathname, output.assetsHashes])
        )

        for (const pathname in functions1) {
          const function1 = functions1[pathname]
          const function2 = functions2[pathname]
          for (const file in function1) {
            const hash1 = function1[file]
            const hash2 = function2[file]
            expect(hash1).toBeString()
            if (hash1 === hash2) {
              throw new Error(
                `Hash for ${pathname} file ${file} did not change with NEXT_HASH_SALT: ${hash1}`
              )
            }
          }
        }
      })
    })
  }
)
