import {
  execute,
  seedDurableCache,
  setupDurableCacheFixture,
} from '../use-cache-cross-deployment-utils'

// durableUseCacheEntries is only supported in Turbopack
;(process.env.IS_TURBOPACK_TEST ? describe : describe.skip)(
  'use-cache-cross-deployment with durableUseCacheEntries',
  () => {
    const { next } = setupDurableCacheFixture(__dirname)

    let key1: Awaited<ReturnType<typeof execute>>
    beforeAll(async () => {
      key1 = await seedDurableCache(next)
    })

    it('should recompute when transitive implementation changes', async () => {
      let value = String(Math.random())
      await next.patchFile(
        'app/logic.ts',
        `export function getDate() {
  return ${JSON.stringify(value)}
}`,
        async () => {
          const key2 = await execute(next, 'NEXT_DEPLOYMENT_ID', 'dpl-id-2')
          // Should not be the same key (because the implementation did change)
          expect(key1.keyRoot).not.toBe(key2.keyRoot)
          expect(key1.dataRoot).not.toBe(key2.dataRoot)
          expect(key2.dataRoot).toBe(value)

          expect(key1.keyPrerender).not.toBe(key2.keyPrerender)
          expect(key1.dataPrerender).not.toBe(key2.dataPrerender)
          expect(key2.dataPrerender).toBe(value)

          expect(key1.keyImportUseClient).not.toBe(key2.keyImportUseClient)
          expect(key1.dataImportUseClient).not.toBe(key2.dataImportUseClient)
          expect(key2.dataImportUseClient).toBe(value)

          expect(key1.keyImportUseClientImage).not.toBe(
            key2.keyImportUseClientImage
          )
          expect(key1.dataImportUseClientImage).not.toBe(
            key2.dataImportUseClientImage
          )
          expect(key2.dataImportUseClientImage).toBe(value)

          expect(key1.keyImportUseClientNested).not.toBe(
            key2.keyImportUseClientNested
          )
          expect(key1.dataImportUseClientNested).not.toBe(
            key2.dataImportUseClientNested
          )
          expect(key2.dataImportUseClientNested).toBe(value)

          expect(key1.keyRoute).not.toBe(key2.keyRoute)
          expect(key1.dataRoute).not.toBe(key2.dataRoute)
          expect(key2.dataRoute).toBe(value)
        }
      )
    })

    // TODO when serializing server reference arguments, we need to include the server reference's
    // entropy in the argument-part of the cache key.
    // But currently, you cannot do anything with the passed server reference anyway.
    it.skip('should recompute when a use cache reference argument changes', async () => {
      await next.patchFile(
        'app/argument-use-cache/action.ts',
        (content) => content.replace("return 'first'", "return 'second'"),
        async () => {
          const key2 = await execute(next, 'NEXT_DEPLOYMENT_ID', 'dpl-id-2')

          expect(key1.keyArgumentUseCache).not.toBe(key2.keyArgumentUseCache)
          expect(key1.dataArgumentUseCache).not.toBe(key2.dataArgumentUseCache)
        }
      )
    })

    // TODO when serializing server reference arguments, we need to include the server reference's
    // entropy in the argument-part of the cache key.
    // But currently, you cannot do anything with the passed server reference anyway.
    // Furthermore, we need to compute the metadata information for `use cache` functions as well.
    it.skip('should recompute when a use server reference argument changes', async () => {
      await next.patchFile(
        'app/argument-use-server/action.ts',
        (content) => content.replace("return 'first'", "return 'second'"),
        async () => {
          const key2 = await execute(next, 'NEXT_DEPLOYMENT_ID', 'dpl-id-2')

          expect(key1.keyArgumentUseServer).not.toBe(key2.keyArgumentUseServer)
          expect(key1.dataArgumentUseServer).not.toBe(
            key2.dataArgumentUseServer
          )
        }
      )
    })

    it('should still work when imported client reference changes', async () => {
      await next.patchFile(
        'app/import-use-client/client.tsx',
        (oldContent) =>
          oldContent
            .replace('Client Component A', 'Client Component B')
            .replace('Button clicked', 'Handle clicked'),
        async () => {
          const key2 = await execute(next, 'NEXT_DEPLOYMENT_ID', 'dpl-id-2')

          expect(key1.keyRoot).toBe(key2.keyRoot)
          expect(key1.dataRoot).toBe(key2.dataRoot)

          expect(key1.keyPrerender).toBe(key2.keyPrerender)
          expect(key1.dataPrerender).toBe(key2.dataPrerender)

          expect(key1.keyRoute).toBe(key2.keyRoute)
          expect(key1.dataRoute).toBe(key2.dataRoute)

          expect(key1.keyImportUseClient).toBe(key2.keyImportUseClient)
          expect(key1.dataImportUseClient).toBe(key2.dataImportUseClient)

          expect(key1.keyImportUseClientNested).toBe(
            key2.keyImportUseClientNested
          )
          expect(key1.dataImportUseClientNested).toBe(
            key2.dataImportUseClientNested
          )

          const browser = await next.browser('/import-use-client')
          expect(await browser.elementById('title').text()).toBe(
            'Client Component B'
          )
          await browser.elementByCss('button').click()
          expect(await browser.elementById('state').text()).toBe(
            'Handle clicked'
          )
        }
      )
    })

    it('should still work when a client reference argument changes', async () => {
      // The client reference is passed as an opaque argument. Instead, we need to make sure that
      // the client reference still uses the up-to-date chunks.

      await next.patchFile(
        'app/argument-use-client/client.tsx',
        (oldContent) =>
          oldContent
            .replace('Client Component A', 'Client Component B')
            .replace('Button clicked', 'Handle clicked'),
        async () => {
          const key2 = await execute(next, 'NEXT_DEPLOYMENT_ID', 'dpl-id-2')

          expect(key1.keyArgumentUseClient).toBe(key2.keyArgumentUseClient)
          expect(key1.dataArgumentUseClient).toBe(key2.dataArgumentUseClient)

          const browser = await next.browser('/argument-use-client')
          expect(await browser.elementById('title').text()).toBe(
            'Client Component B'
          )
          await browser.elementByCss('button').click()
          expect(await browser.elementById('state').text()).toBe(
            'Handle clicked'
          )
        }
      )
    })
  }
)
