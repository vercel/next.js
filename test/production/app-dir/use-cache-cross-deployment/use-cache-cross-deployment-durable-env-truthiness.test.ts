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

    async function readData(pathname: string) {
      // These elements contain server-rendered data; no client interaction is
      // needed to observe the cache lookup and its resulting value.
      const data = (await next.render$(pathname))('#data')
      expect(data).toHaveLength(1)
      return data.text()
    }

    function executeDeployment(id: string) {
      return execute(next, 'NEXT_DEPLOYMENT_ID', id, false, readData)
    }

    beforeAll(async () => {
      await seedDurableCache(next, readData)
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
            const unset = await executeDeployment('dpl-id-unset')

            next.env['FOOBAR'] = ''
            const falsy = await executeDeployment('dpl-id-falsy')

            // unset -> falsy revalidates
            expect(unset.keyRoot).not.toBe(falsy.keyRoot)
            expect(unset.dataRoot).not.toBe(falsy.dataRoot)
            expect(unset.dataRoot).toEndWith(':false')

            next.env['FOOBAR'] = 'truthy-1'
            const truthy1 = await executeDeployment('dpl-id-truthy-1')

            // falsy -> truthy revalidates
            expect(falsy.keyRoot).not.toBe(truthy1.keyRoot)
            expect(falsy.dataRoot).not.toBe(truthy1.dataRoot)
            expect(falsy.dataRoot).toEndWith(':false')
            expect(truthy1.dataRoot).toEndWith(':true')

            next.env['FOOBAR'] = 'truthy-2'
            const truthy2 = await executeDeployment('dpl-id-truthy-2')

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
