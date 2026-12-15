import { setupDebugBuildPaths } from './debug-build-paths-utils'

describe('debug-build-paths', () => {
  describe('default fixture', () => {
    const { next } = setupDebugBuildPaths('default')

    describe('metadata routes', () => {
      it.each([
        {
          name: 'an image handler in a dynamic segment',
          pattern: 'app/blog/[slug]/opengraph-image.tsx',
          routes: ['/blog/[slug]/opengraph-image/route'],
        },
        {
          name: 'global metadata handlers',
          pattern: 'app/robots.ts,app/manifest.ts',
          routes: ['/manifest.webmanifest/route', '/robots.txt/route'],
        },
        {
          name: 'a handler with generateSitemaps',
          pattern: 'app/sitemap.ts',
          routes: ['/sitemap/[__metadata_id__]/route'],
        },
      ])('should build only $name', async ({ pattern, routes }) => {
        const buildResult = await next.build({
          args: ['--debug-build-paths', pattern],
        })
        expect(buildResult.exitCode).toBe(0)

        const appPathsManifest = JSON.parse(
          await next.readFile('.next/server/app-paths-manifest.json')
        )
        const builtRoutes = Object.keys(appPathsManifest)
          .filter(
            (route) =>
              route !== '/_not-found/page' && route !== '/_global-error/page'
          )
          .sort()
        expect(builtRoutes).toEqual(routes)
      })
    })
  })
})
