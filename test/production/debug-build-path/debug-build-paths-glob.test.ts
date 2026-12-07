import { getTreeView, setupDebugBuildPaths } from './debug-build-paths-utils'

describe('debug-build-paths', () => {
  describe('default fixture', () => {
    const { next } = setupDebugBuildPaths('default')

    describe('glob pattern matching', () => {
      it('should match app and pages routes with glob patterns', async () => {
        const buildResult = await next.build({
          args: ['--debug-build-paths', 'pages/**/*.tsx,app/page.tsx'],
        })
        expect(buildResult.exitCode).toBe(0)
        expect(buildResult.cliOutput).toBeDefined()

        expect(getTreeView(buildResult.cliOutput)).toMatchInlineSnapshot(`
         "Route (app)
         ┌ ○ /
         └ ○ /_not-found
         Route (pages)
         ┌   /_app
         ├ ○ /404
         ├ ○ /500
         ├ ○ /bar
         ├ ○ /foo
         └ ○ /with-index"
        `)
      })

      it('should match nested routes with app/blog/**/page.tsx pattern', async () => {
        const buildResult = await next.build({
          args: ['--debug-build-paths', 'app/blog/**/page.tsx'],
        })
        expect(buildResult.exitCode).toBe(0)
        expect(buildResult.cliOutput).toBeDefined()

        // Should build the blog route
        expect(getTreeView(buildResult.cliOutput)).toMatchInlineSnapshot(`
         "Route (app)
         ┌ ○ /_not-found
         ├ ƒ /blog/[slug]
         └ ƒ /blog/[slug]/comments"
        `)
      })

      it('should match dynamic routes with glob before brackets like app/**/[slug]/page.tsx', async () => {
        const buildResult = await next.build({
          args: ['--debug-build-paths', 'app/**/[slug]/page.tsx'],
        })
        expect(buildResult.exitCode).toBe(0)
        expect(buildResult.cliOutput).toBeDefined()

        // Should build the blog/[slug] route
        expect(getTreeView(buildResult.cliOutput)).toMatchInlineSnapshot(`
         "Route (app)
         ┌ ○ /_not-found
         └ ƒ /blog/[slug]"
        `)
      })

      it('should match hybrid pattern with literal [slug] and glob **', async () => {
        // Test pattern: app/blog/[slug]/**/page.tsx
        // [slug] should be treated as literal directory (exists on disk)
        // ** should be treated as glob (match any depth)
        const buildResult = await next.build({
          args: ['--debug-build-paths', 'app/blog/[slug]/**/page.tsx'],
        })
        expect(buildResult.exitCode).toBe(0)
        expect(buildResult.cliOutput).toBeDefined()

        // Should build both blog/[slug] and blog/[slug]/comments routes
        expect(getTreeView(buildResult.cliOutput)).toMatchInlineSnapshot(`
         "Route (app)
         ┌ ○ /_not-found
         ├ ƒ /blog/[slug]
         └ ƒ /blog/[slug]/comments"
        `)
      })

      it('should match multiple app routes with explicit patterns', async () => {
        const buildResult = await next.build({
          args: [
            '--debug-build-paths',
            'app/page.tsx,app/about/page.tsx,app/dashboard/page.tsx,app/blog/**/page.tsx',
          ],
        })
        expect(buildResult.exitCode).toBe(0)
        expect(buildResult.cliOutput).toBeDefined()

        // Should build specified app routes
        expect(getTreeView(buildResult.cliOutput)).toMatchInlineSnapshot(`
         "Route (app)
         ┌ ○ /
         ├ ○ /_not-found
         ├ ○ /about
         ├ ƒ /blog/[slug]
         ├ ƒ /blog/[slug]/comments
         └ ○ /dashboard"
        `)
      })

      it('should build routes inside route groups', async () => {
        const buildResult = await next.build({
          args: ['--debug-build-paths', 'app/(group)/**/page.tsx'],
        })
        expect(buildResult.exitCode).toBe(0)

        // Route groups are stripped from the path, so /nested instead of /(group)/nested
        expect(getTreeView(buildResult.cliOutput)).toMatchInlineSnapshot(`
         "Route (app)
         ┌ ○ /_not-found
         └ ○ /nested"
        `)
      })

      it('should build routes with parallel routes', async () => {
        const buildResult = await next.build({
          args: ['--debug-build-paths', 'app/parallel-test/**/page.tsx'],
        })
        expect(buildResult.exitCode).toBe(0)
        // Parallel route segments (@sidebar) are stripped from the path
        expect(getTreeView(buildResult.cliOutput)).toMatchInlineSnapshot(`
         "Route (app)
         ┌ ○ /_not-found
         └ ○ /parallel-test"
        `)
      })
    })
  })
})
