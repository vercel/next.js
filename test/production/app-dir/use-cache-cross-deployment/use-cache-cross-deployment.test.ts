import { nextTestSetup } from 'e2e-utils'
import { execute } from '../use-cache-cross-deployment-utils'

describe.each(['NEXT_DEPLOYMENT_ID', 'BUILD_ID', 'default'])(
  'use-cache-cross-deployment with %s',
  (envKey) => {
    const { next } = nextTestSetup({
      files: __dirname,
      disableAutoSkewProtection: true,
      skipStart: true,
    })

    // In the future, this assertion can be relaxed to only prevent sharing if the implementation
    // changed.
    it('should not have the same cache key across deployments', async () => {
      const key1 = await execute(next, envKey, 'dpl-id-1')
      const key2 = await execute(next, envKey, 'dpl-id-2')
      // Second run should not use the same key
      expect(key1.keyRoot).not.toBe(key2.keyRoot)
      expect(key1.dataRoot).not.toBe(key2.dataRoot)

      expect(key1.keyPrerender).not.toBe(key2.keyPrerender)
      expect(key1.dataPrerender).not.toBe(key2.dataPrerender)

      expect(key1.keyImportUseClient).not.toBe(key2.keyImportUseClient)
      expect(key1.dataImportUseClient).not.toBe(key2.dataImportUseClient)

      expect(key1.keyImportUseClientImage).not.toBe(
        key2.keyImportUseClientImage
      )
      expect(key1.dataImportUseClientImage).not.toBe(
        key2.dataImportUseClientImage
      )

      expect(key1.keyImportUseClientNested).not.toBe(
        key2.keyImportUseClientNested
      )
      expect(key1.dataImportUseClientNested).not.toBe(
        key2.dataImportUseClientNested
      )

      expect(key1.keyRoute).not.toBe(key2.keyRoute)
      expect(key1.dataRoute).not.toBe(key2.dataRoute)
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
  }
)
