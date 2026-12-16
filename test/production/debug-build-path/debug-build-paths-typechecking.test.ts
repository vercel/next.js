import { getTreeView, setupDebugBuildPaths } from './debug-build-paths-utils'

describe('debug-build-paths', () => {
  describe('default fixture', () => {
    const { next } = setupDebugBuildPaths('default')

    describe('typechecking with debug-build-paths', () => {
      it('should skip typechecking for excluded app routes', async () => {
        // Build only pages routes, excluding app routes with type error
        const buildResult = await next.build({
          args: ['--debug-build-paths', 'pages/foo.tsx'],
        })
        // Build should succeed because the file with type error is not checked
        expect(buildResult.exitCode).toBe(0)
        expect(getTreeView(buildResult.cliOutput)).toMatchInlineSnapshot(`
         "Route (pages)
         ┌   /_app
         ├ ○ /404
         ├ ○ /500
         └ ○ /foo"
        `)
      })

      it('should fail typechecking when route with type error is included', async () => {
        // Build all app routes including the one with type error
        const buildResult = await next.build({
          args: ['--debug-build-paths', 'app/**/page.tsx'],
        })
        // Build should fail due to type error in with-type-error/page.tsx
        expect(buildResult.exitCode).toBe(1)
        expect(buildResult.cliOutput).toContain('Type error')
        expect(buildResult.cliOutput).toContain('with-type-error/page.tsx')
      })
    })
  })
})
