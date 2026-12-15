import { setupDebugBuildPaths } from './debug-build-paths-utils'

export function testMetadataRoutes(
  cases: { name: string; pattern: string; routes: string[] }[]
) {
  describe('debug-build-paths', () => {
    describe('default fixture', () => {
      const { next } = setupDebugBuildPaths('default')

      describe('metadata routes', () => {
        it.each(cases)(
          'should build only $name',
          async ({ pattern, routes }) => {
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
                  route !== '/_not-found/page' &&
                  route !== '/_global-error/page'
              )
              .sort()
            expect(builtRoutes).toEqual(routes)
          }
        )
      })
    })
  })
}
