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

    beforeAll(async () => {
      await seedDurableCache(next)
    })

    it('should not miss when an env var changes during cache generation', async () => {
      // Regression test for mutating env vars which changes the cache key mid-rendering and breaks
      // the multi-phase rendering process (be it within the next build prerendering, or in the
      // resume case at runtime).
      // RDC stores cache entries, and we should use those entries regardless of whether env vars
      // changed in the meantime (among other things, to prevent tearing).
      //
      // Error: Route "foo": Unexpected cache miss after cache warming phase during prerendering.
      // This is likely caused by non-deterministic arguments that differ between the cache warming
      // phase and the final prerender phase (e.g. unstable array order). Ensure that arguments
      // passed to cached functions are deterministic.
      //
      // Error: Route "foo": Next.js encountered uncached or runtime data during prerendering.
      await next.stop()
      delete next.env.MUTATED_DURING_CACHE_GENERATION

      try {
        await next.start()
        const output = next.getCliOutputFromHere()
        const browser = await next.browser('/env-mutation/test')

        expect(output()).not.toContain('Error')
        expect(output()).not.toContain(
          'Unexpected cache miss after cache warming phase during prerendering'
        )
        expect(await browser.elementById('data').text()).toBe('test:unset')
      } finally {
        await next.stop()
        delete next.env.MUTATED_DURING_CACHE_GENERATION
      }
    })

    it('should recompute when runtime env var changes', async () => {
      let foobar1 = String(Math.random())
      let foobar2 = String(Math.random())
      try {
        next.env['FOOBAR'] = foobar1
        const key1 = await execute(next, 'NEXT_DEPLOYMENT_ID', 'dpl-id-1')

        next.env['FOOBAR'] = foobar2
        const key2 = await execute(next, 'NEXT_DEPLOYMENT_ID', 'dpl-id-2')
        // Should not be the same key (because process.env.FOOBAR is read at runtime and changed)
        expect(key1.keyRoot).not.toBe(key2.keyRoot)
        expect(key1.dataRoot).toEndWith(`:${foobar1}`)
        expect(key2.dataRoot).toEndWith(`:${foobar2}`)
        // The env var value should not be leaked into the cache key, only hashes of it.
        expect(key1.keyRoot).not.toContain(foobar1)
        expect(key2.keyRoot).not.toContain(foobar2)

        expect(key1.keyNested).not.toBe(key2.keyNested)
        expect(key1.dataNested).toEndWith(`:${foobar1}`)
        expect(key2.dataNested).toEndWith(`:${foobar2}`)
        expect(key1.keyNested).not.toContain(foobar1)
        expect(key2.keyNested).not.toContain(foobar2)

        expect(key1.keyPrerender).not.toBe(key2.keyPrerender)
        expect(key1.dataPrerender).toEndWith(`:${foobar1}`)
        expect(key2.dataPrerender).toEndWith(`:${foobar2}`)
        expect(key1.keyPrerender).not.toContain(foobar1)
        expect(key2.keyPrerender).not.toContain(foobar2)

        expect(key1.keyImportUseClient).not.toBe(key2.keyImportUseClient)
        expect(key1.dataImportUseClient).toEndWith(`:${foobar1}`)
        expect(key2.dataImportUseClient).toEndWith(`:${foobar2}`)
        expect(key1.keyImportUseClient).not.toContain(foobar1)
        expect(key2.keyImportUseClient).not.toContain(foobar2)

        expect(key1.keyImportUseClientNested).not.toBe(
          key2.keyImportUseClientNested
        )
        expect(key1.dataImportUseClientNested).toEndWith(`:${foobar1}`)
        expect(key2.dataImportUseClientNested).toEndWith(`:${foobar2}`)
        expect(key1.keyImportUseClientNested).not.toContain(foobar1)
        expect(key2.keyImportUseClientNested).not.toContain(foobar2)

        expect(key1.keyRoute).not.toBe(key2.keyRoute)
        expect(key1.dataRoute).toEndWith(`:${foobar1}`)
        expect(key2.dataRoute).toEndWith(`:${foobar2}`)
        expect(key1.keyRoute).not.toContain(foobar1)
        expect(key2.keyRoute).not.toContain(foobar2)
      } finally {
        delete next.env['FOOBAR']
      }
    })

    it('should recompute when runtime env var truthiness changes', async () => {
      await next.patchFile(
        'app/logic.ts',
        `export function getDate() {
  return new Date().toISOString() + ':' + Boolean(process.env.FOOBAR)
}`,
        async () => {
          try {
            delete next.env['FOOBAR']
            const unset = await execute(
              next,
              'NEXT_DEPLOYMENT_ID',
              'dpl-id-unset'
            )

            next.env['FOOBAR'] = ''
            const falsy = await execute(
              next,
              'NEXT_DEPLOYMENT_ID',
              'dpl-id-falsy'
            )

            // unset -> falsy revalidates
            expect(unset.keyRoot).not.toBe(falsy.keyRoot)
            expect(unset.dataRoot).not.toBe(falsy.dataRoot)
            expect(unset.dataRoot).toEndWith(':false')

            next.env['FOOBAR'] = 'truthy-1'
            const truthy1 = await execute(
              next,
              'NEXT_DEPLOYMENT_ID',
              'dpl-id-truthy-1'
            )

            // falsy -> truthy revalidates
            expect(falsy.keyRoot).not.toBe(truthy1.keyRoot)
            expect(falsy.dataRoot).not.toBe(truthy1.dataRoot)
            expect(falsy.dataRoot).toEndWith(':false')
            expect(truthy1.dataRoot).toEndWith(':true')

            next.env['FOOBAR'] = 'truthy-2'
            const truthy2 = await execute(
              next,
              'NEXT_DEPLOYMENT_ID',
              'dpl-id-truthy-2'
            )

            // truthy -> different truthy DOESN'T revalidate
            expect(truthy1.keyRoot).toBe(truthy2.keyRoot)
            expect(truthy1.dataRoot).toBe(truthy2.dataRoot)
          } finally {
            delete next.env['FOOBAR']
          }
        }
      )
    })
  }
)
