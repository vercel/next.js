import { nextTestSetup } from 'e2e-utils'
import { getCodeHashes } from '../use-cache-code-hash-utils'

// `durableUseCacheEntries` is only supported by by Turbopack.
;(process.env.IS_TURBOPACK_TEST ? describe : describe.skip)(
  'app-dir - use-cache-code-hash',
  () => {
    describe('basic', () => {
      const { next } = nextTestSetup({
        files: __dirname,
      })

      it('emits codeHash only for use-cache functions', async () => {
        const values = Object.values(await getCodeHashes(next))
        const valuesWithoutCodeHash = values.filter(
          (e) => typeof e.codeHash !== 'string'
        )
        expect(valuesWithoutCodeHash.map((v) => v.page)).toMatchInlineSnapshot(`
         [
           "app/env-dynamic/page",
           "app/use-server/page",
         ]
        `)
      })

      it('omits durability when process.env is accessed dynamically', async () => {
        // `app/env-dynamic/logic.tsx` passes `process.env` to a function, so any
        // env var could be read and the runtime env var list would be incomplete.
        const manifest = await next.readJSON(
          '.next/server/server-reference-manifest.json'
        )
        const entries = Object.values<any>(manifest.node).filter(
          (entry) => entry.workers['app/env-dynamic/page'] !== undefined
        )
        expect(entries).toHaveLength(1)
        const [entry] = entries
        const worker = entry.workers['app/env-dynamic/page']
        expect(worker.durability).toBeUndefined()
        expect(entry.durability).toBeUndefined()
        // Root param tracking doesn't depend on env vars, so it's still emitted.
        expect(worker.rootParamDependencies).toBeDefined()
      })

      it('emits root dependencies alongside durability', async () => {
        const manifest = await next.readJSON(
          '.next/server/server-reference-manifest.json'
        )
        let cacheWorkers = 0
        for (const entry of Object.values<any>(manifest.node)) {
          for (const [workerKey, worker] of Object.entries<any>(
            entry.workers
          )) {
            if (worker.durability !== undefined) {
              cacheWorkers++
              expect(worker.rootParamDependencies).toBeDefined()
            } else if (workerKey !== 'app/env-dynamic/page') {
              // `app/env-dynamic/page` is a use-cache function without
              // durability (dynamic `process.env` access).
              expect(worker.rootParamDependencies).toBeUndefined()
            }
          }
        }
        expect(cacheWorkers).toBeGreaterThan(0)
      })

      it('hashes and renders a cached function that uses a bundled Node.js worker', async () => {
        const hashes = await getCodeHashes(next, [
          'app/use-cache-node-worker/page',
        ])
        expect(hashes).toHaveLength(1)
        expect(hashes[0].codeHash).toEqual(expect.any(String))

        const $ = await next.render$('/use-cache-node-worker')
        expect($('p').text()).toBe('node-worker-v1')
      })

      it('tracks both branches when an env var condition is only known at runtime', async () => {
        const hashes = await getCodeHashes(next, ['app/env-conditional/page'])
        expect(hashes).toHaveLength(1)
        expect(hashes[0].codeHash).toEqual(expect.any(String))
        expect(hashes[0].runtimeEnvVarsRead).toEqual(
          expect.arrayContaining([
            'TEST_CONDITIONAL',
            'TEST_OTHER_VALUE',
            'TEST_VALUE',
          ])
        )
      })

      it('lists non-inlined runtime env vars', async () => {
        const data = await getCodeHashes(next)
        expect(
          Object.fromEntries(
            data
              .filter((d) => d.runtimeEnvVarsRead || d.runtimeEnvVarsExistence)
              .map((d) => [
                d.page,
                [
                  ...d.runtimeEnvVarsRead,
                  ...d.runtimeEnvVarsExistence.map((v) => `exist ${v}`),
                ],
              ])
          )
        ).toMatchInlineSnapshot(`
         {
           "app/env-conditional/page": [
             "NEXT_OTEL_PERFORMANCE_PREFIX",
             "NEXT_OTEL_VERBOSE",
             "NEXT_SERVER_ACTIONS_ENCRYPTION_KEY",
             "TEST_CONDITIONAL",
             "TEST_OTHER_VALUE",
             "TEST_VALUE",
             "exist NEXT_PRIVATE_DEBUG_CACHE",
             "exist NEXT_PRIVATE_DEBUG_RUNTIME_DATA",
             "exist NEXT_PRIVATE_DEBUG_VALIDATION",
             "exist __NEXT_DEV_SERVER",
           ],
           "app/env-existence/page": [
             "NEXT_OTEL_PERFORMANCE_PREFIX",
             "NEXT_OTEL_VERBOSE",
             "NEXT_SERVER_ACTIONS_ENCRYPTION_KEY",
             "exist BAR",
             "exist FOO",
             "exist NEXT_PRIVATE_DEBUG_CACHE",
             "exist NEXT_PRIVATE_DEBUG_RUNTIME_DATA",
             "exist NEXT_PRIVATE_DEBUG_VALIDATION",
             "exist __NEXT_DEV_SERVER",
           ],
           "app/next-image-props/page": [
             "NEXT_DEPLOYMENT_ID",
             "NEXT_OTEL_PERFORMANCE_PREFIX",
             "NEXT_OTEL_VERBOSE",
             "NEXT_SERVER_ACTIONS_ENCRYPTION_KEY",
             "exist NEXT_PRIVATE_DEBUG_CACHE",
             "exist NEXT_PRIVATE_DEBUG_RUNTIME_DATA",
             "exist NEXT_PRIVATE_DEBUG_VALIDATION",
             "exist __NEXT_DEV_SERVER",
           ],
           "app/next-image/page": [
             "NEXT_OTEL_PERFORMANCE_PREFIX",
             "NEXT_OTEL_VERBOSE",
             "NEXT_SERVER_ACTIONS_ENCRYPTION_KEY",
             "exist NEXT_PRIVATE_DEBUG_CACHE",
             "exist NEXT_PRIVATE_DEBUG_RUNTIME_DATA",
             "exist NEXT_PRIVATE_DEBUG_VALIDATION",
             "exist __NEXT_DEV_SERVER",
           ],
           "app/use-cache-client/page": [
             "NEXT_OTEL_PERFORMANCE_PREFIX",
             "NEXT_OTEL_VERBOSE",
             "NEXT_SERVER_ACTIONS_ENCRYPTION_KEY",
             "exist NEXT_PRIVATE_DEBUG_CACHE",
             "exist NEXT_PRIVATE_DEBUG_RUNTIME_DATA",
             "exist NEXT_PRIVATE_DEBUG_VALIDATION",
             "exist __NEXT_DEV_SERVER",
           ],
           "app/use-cache-import/page": [
             "NEXT_OTEL_PERFORMANCE_PREFIX",
             "NEXT_OTEL_VERBOSE",
             "NEXT_RUNTIME",
             "NEXT_SERVER_ACTIONS_ENCRYPTION_KEY",
             "exist NEXT_PRIVATE_DEBUG_CACHE",
             "exist NEXT_PRIVATE_DEBUG_RUNTIME_DATA",
             "exist NEXT_PRIVATE_DEBUG_VALIDATION",
             "exist __NEXT_DEV_SERVER",
           ],
           "app/use-cache-node-worker/page": [
             "NEXT_OTEL_PERFORMANCE_PREFIX",
             "NEXT_OTEL_VERBOSE",
             "NEXT_SERVER_ACTIONS_ENCRYPTION_KEY",
             "exist NEXT_PRIVATE_DEBUG_CACHE",
             "exist NEXT_PRIVATE_DEBUG_RUNTIME_DATA",
             "exist NEXT_PRIVATE_DEBUG_VALIDATION",
             "exist __NEXT_DEV_SERVER",
           ],
           "app/use-cache-url/page": [
             "NEXT_OTEL_PERFORMANCE_PREFIX",
             "NEXT_OTEL_VERBOSE",
             "NEXT_SERVER_ACTIONS_ENCRYPTION_KEY",
             "exist NEXT_PRIVATE_DEBUG_CACHE",
             "exist NEXT_PRIVATE_DEBUG_RUNTIME_DATA",
             "exist NEXT_PRIVATE_DEBUG_VALIDATION",
             "exist __NEXT_DEV_SERVER",
           ],
           "app/use-cache-worker/page": [
             "NEXT_OTEL_PERFORMANCE_PREFIX",
             "NEXT_OTEL_VERBOSE",
             "NEXT_SERVER_ACTIONS_ENCRYPTION_KEY",
             "exist NEXT_PRIVATE_DEBUG_CACHE",
             "exist NEXT_PRIVATE_DEBUG_RUNTIME_DATA",
             "exist NEXT_PRIVATE_DEBUG_VALIDATION",
             "exist __NEXT_DEV_SERVER",
           ],
           "app/use-cache/page": [
             "BUNDLED_NON_INLINED_ENVVAR",
             "EXTERNAL_ENV_VAR",
             "NEXT_OTEL_PERFORMANCE_PREFIX",
             "NEXT_OTEL_VERBOSE",
             "NEXT_SERVER_ACTIONS_ENCRYPTION_KEY",
             "exist NEXT_PRIVATE_DEBUG_CACHE",
             "exist NEXT_PRIVATE_DEBUG_RUNTIME_DATA",
             "exist NEXT_PRIVATE_DEBUG_VALIDATION",
             "exist __NEXT_DEV_SERVER",
           ],
         }
        `)
      })
    })
  }
)
