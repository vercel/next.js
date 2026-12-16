import { setupNativeGoRouteTest } from '../native-route-go-utils'

// @force-gate turbopack && !deploy
describe('native-route-go', () => {
  const { next, data } = setupNativeGoRouteTest(__dirname, { skipStart: true })

  it('includes basePath in rewritten Go destination URLs', async () => {
    const config = await next.readFile('next.config.ts')
    try {
      await next.patchFile(
        'next.config.ts',
        config.replace(
          'experimental:',
          "basePath: '/go-base',\n  experimental:"
        )
      )
      await next.start()
      expect(await data('/go-base/rewritten/a%2Fb?sort=asc')).toMatchObject({
        id: 'a/b',
        path: '/go-base/native/a%2Fb',
        requestURI: '/go-base/native/a%2Fb?sort=asc',
        query: 'sort=asc',
      })
      const response = await next.fetch(
        '/go-base/optional-alias/one%2Ftwo/three%20four?sort=asc'
      )
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        params: ['one/two', 'three four'],
        path: '/go-base/adapter-optional/one%2Ftwo/three%20four',
        requestURI: '/go-base/adapter-optional/one%2Ftwo/three%20four?sort=asc',
        query: 'sort=asc',
      })
    } finally {
      await next.stop()
      await next.patchFile('next.config.ts', config)
    }
  })
})
