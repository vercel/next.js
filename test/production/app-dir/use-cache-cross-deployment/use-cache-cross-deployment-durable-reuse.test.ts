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

    describe('behavioral tests', () => {
      it('client component should return baseline', async () => {
        const browser = await next.browser('/import-use-client')
        expect(await browser.elementById('title').text()).toBe(
          'Client Component A'
        )
        await browser.elementByCss('button').click()
        expect(await browser.elementById('state').text()).toBe('Button clicked')
        await browser.close()
      })

      it('should share a durable cache entry between an App Page and an API route', async () => {
        await next.stop()
        await next.start()

        try {
          const page = await next.render$('/page-api')
          const pageValue = page('#page-api-data').text()
          expect(pageValue).not.toBeEmpty()

          const response = await next.fetch('/page-api/api')
          expect(response.status).toBe(200)
          expect(await response.text()).toBe(pageValue)

          const secondPage = await next.render$('/page-api')
          expect(secondPage('#page-api-data').text()).toBe(pageValue)
        } finally {
          await next.stop()
        }
      })

      it('should not share a durable cache entry returning an asset URL between an App Page and an API route', async () => {
        await next.stop()
        await next.start()

        try {
          const page = await next.render$('/page-api-url')
          const pageValue = page('#page-api-url').text()
          expect(pageValue).toMatch(/^\/_next\/static\/media\//)

          const response = await next.fetch('/page-api-url/api')
          expect(response.status).toBe(200)
          const apiValue = await response.text()
          expect(apiValue).toMatch(/^file:\/\//)
          // Even with identical source code and arguments, the asset URL is
          // resolved in a different chunking context and must not reuse the entry.
          expect(apiValue).not.toBe(pageValue)

          const secondPage = await next.render$('/page-api-url')
          expect(secondPage('#page-api-url').text()).toBe(pageValue)
          const secondResponse = await next.fetch('/page-api-url/api')
          expect(secondResponse.status).toBe(200)
          expect(await secondResponse.text()).toBe(apiValue)
        } finally {
          await next.stop()
        }
      })
    })

    describe('durable cache reuse across deployments', () => {
      let key1: Awaited<ReturnType<typeof execute>>
      let key2: Awaited<ReturnType<typeof execute>>
      beforeAll(async () => {
        await next.stop()
        key1 = await execute(next, 'NEXT_DEPLOYMENT_ID', 'dpl-id-1', true)
        key2 = await execute(next, 'NEXT_DEPLOYMENT_ID', 'dpl-id-2', true)
      })

      afterAll(async () => {
        await next.stop()
        delete next.env.NEXT_DEPLOYMENT_ID
      })

      it('should not recompute when nothing changes', () => {
        // The root page renders at request time and lives in a route group.
        expect(key1.keyRoot).toBe(key2.keyRoot)
        expect(key1.dataRoot).toBe(key2.dataRoot)

        // The prerender page also lives in a route group.
        expect(key1.keyPrerender).toBe(key2.keyPrerender)
        expect(key1.dataPrerender).toBe(key2.dataPrerender)

        expect(key1.keyRoute).toBe(key2.keyRoute)
        expect(key1.dataRoute).toBe(key2.dataRoute)

        expect(key1.keyImportUseClient).toBe(key2.keyImportUseClient)
        expect(key1.dataImportUseClient).toBe(key2.dataImportUseClient)

        expect(key1.keyImportUseClientImage).toBe(key2.keyImportUseClientImage)
        expect(key1.dataImportUseClientImage).toBe(
          key2.dataImportUseClientImage
        )
        expect(key1.imageSrc).toContain('dpl=dpl-id-1')
        expect(key2.imageSrc).toContain('dpl=dpl-id-2')

        expect(key1.keyImportUseClientNested).toBe(
          key2.keyImportUseClientNested
        )
        expect(key1.dataImportUseClientNested).toBe(
          key2.dataImportUseClientNested
        )
      })

      it.each([
        ['generateMetadata', 'metadata'],
        ['generateViewport', 'viewport'],
        ['a grouped route handler', 'route'],
        ['a parallel route', 'parallel'],
        ['an intercepted route', 'intercept'],
      ])('should reuse durable entries in %s', (_name, kind) => {
        expect(key1.runtimeValues[kind]).not.toBeEmpty()
        expect(key2.runtimeValues[kind]).toBe(key1.runtimeValues[kind])
      })

      // TODO This is the usual case of RSC -> client component -> server action
      // @force-gate TODO
      it('should reuse durable entries in a Server Action', () => {
        expect(key1.runtimeValues.action).not.toBeEmpty()
        expect(key2.runtimeValues.action).toBe(key1.runtimeValues.action)
      })

      it.each([
        ['layout generateStaticParams', 'generator-layout'],
        ['child generateStaticParams', 'generator-layout'],
        ['route-handler generateStaticParams', 'generator-route'],
        ['generateSitemaps', 'generator-sitemap'],
        ['generateImageMetadata', 'generator-image'],
        ['page generateStaticParams', 'static-params'],
      ])('should reuse durable entries in %s', (_name, route) => {
        expect(key1.prerenderedRoutes[route].value).not.toBeEmpty()
        expect(key2.prerenderedRoutes[route]).toEqual(
          key1.prerenderedRoutes[route]
        )
      })
    })
  }
)
