import { getTreeView, setupDebugBuildPaths } from './debug-build-paths-utils'

describe('debug-build-paths', () => {
  describe('default fixture', () => {
    const { next } = setupDebugBuildPaths('default')

    describe('explicit path formats', () => {
      it('should build single page with pages/ prefix', async () => {
        const buildResult = await next.build({
          args: ['--debug-build-paths', 'pages/foo.tsx'],
        })
        expect(buildResult.exitCode).toBe(0)
        expect(buildResult.cliOutput).toBeDefined()

        // Should only build the specified page and support entries.
        expect(getTreeView(buildResult.cliOutput)).toMatchInlineSnapshot(`
         "Route (pages)
         ┌   /_app
         ├ ○ /404
         ├ ○ /500
         └ ○ /foo"
        `)

        const pagesManifest = JSON.parse(
          await next.readFile('.next/server/pages-manifest.json')
        )
        expect(pagesManifest).toContainKeys([
          '/foo',
          '/404',
          '/500',
          '/_app',
          '/_document',
          '/_error',
        ])
      })

      it('should build multiple pages routes', async () => {
        const buildResult = await next.build({
          args: ['--debug-build-paths', 'pages/foo.tsx,pages/bar.tsx'],
        })
        expect(buildResult.exitCode).toBe(0)
        expect(buildResult.cliOutput).toBeDefined()

        // Should build both specified pages
        expect(getTreeView(buildResult.cliOutput)).toMatchInlineSnapshot(`
         "Route (pages)
         ┌   /_app
         ├ ○ /404
         ├ ○ /500
         ├ ○ /bar
         └ ○ /foo"
        `)
      })

      it('should not include custom page support entries for an API-only build', async () => {
        const buildResult = await next.build({
          args: ['--debug-build-paths', 'pages/api/hello.ts'],
        })
        expect(buildResult.exitCode).toBe(0)

        const pagesManifest = JSON.parse(
          await next.readFile('.next/server/pages-manifest.json')
        )
        expect(pagesManifest).toContainKeys(['/api/hello'])
        expect(pagesManifest).not.toContainKeys(['/500'])
        expect(
          await next.readFile('.next/server/pages/404.html')
        ).not.toContain('Custom 404')
      })

      it('should build dynamic route with literal [slug] path', async () => {
        // Test that literal paths with brackets work without escaping
        // The path is checked for file existence before being treated as glob
        const buildResult = await next.build({
          args: ['--debug-build-paths', 'app/blog/[slug]/page.tsx'],
        })
        expect(buildResult.exitCode).toBe(0)
        expect(buildResult.cliOutput).toBeDefined()

        // Should build only the blog/[slug] route
        expect(getTreeView(buildResult.cliOutput)).toMatchInlineSnapshot(`
         "Route (app)
         ┌ ○ /_not-found
         └ ƒ /blog/[slug]"
        `)
      })
    })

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
