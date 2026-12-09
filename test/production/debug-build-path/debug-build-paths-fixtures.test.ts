import { getTreeView, setupDebugBuildPaths } from './debug-build-paths-utils'

describe('debug-build-paths', () => {
  describe('src-dir fixture', () => {
    const { next } = setupDebugBuildPaths('src-dir')

    it('should resolve app patterns with explicit src/ prefix', async () => {
      const buildResult = await next.build({
        args: ['--debug-build-paths', 'src/app/blog/[slug]/page.tsx'],
      })
      expect(buildResult.exitCode).toBe(0)
      expect(getTreeView(buildResult.cliOutput)).toMatchInlineSnapshot(`
       "Route (app)
       ┌ ○ /_not-found
       └ ƒ /blog/[slug]"
      `)
    })

    it('should resolve app patterns without src/ prefix when project uses src/app', async () => {
      const buildResult = await next.build({
        args: ['--debug-build-paths', 'app/blog/[slug]/page.tsx'],
      })
      expect(buildResult.exitCode).toBe(0)
      expect(getTreeView(buildResult.cliOutput)).toMatchInlineSnapshot(`
       "Route (app)
       ┌ ○ /_not-found
       └ ƒ /blog/[slug]"
      `)
    })

    // Backslashes separate paths on Windows. Elsewhere, an escaped bracket
    // received by Next.js denotes a literal bracket.
    it('should resolve app patterns containing backslashes', async () => {
      const pattern =
        process.platform === 'win32'
          ? 'src\\app\\blog\\[slug]\\page.tsx'
          : 'src/app/blog/\\[slug\\]/page.tsx'
      const buildResult = await next.build({
        args: ['--debug-build-paths', pattern],
      })
      expect(buildResult.exitCode).toBe(0)
      expect(buildResult.cliOutput).not.toContain('did not match any files')
      expect(getTreeView(buildResult.cliOutput)).toMatchInlineSnapshot(`
       "Route (app)
       ┌ ○ /_not-found
       └ ƒ /blog/[slug]"
      `)
      const appPathsManifest = JSON.parse(
        await next.readFile('.next/server/app-paths-manifest.json')
      )
      expect(appPathsManifest).toHaveProperty(['/blog/[slug]/page'])
    })

    it('should resolve pages patterns without src/ prefix when project uses src/pages', async () => {
      const buildResult = await next.build({
        args: ['--debug-build-paths', 'pages/foo.tsx'],
      })
      expect(buildResult.exitCode).toBe(0)
      expect(getTreeView(buildResult.cliOutput)).toMatchInlineSnapshot(`
       "Route (pages)
       ┌ ○ /404
       └ ○ /foo"
      `)
    })

    it('should resolve glob patterns without src/ prefix when project uses src/app', async () => {
      const buildResult = await next.build({
        args: ['--debug-build-paths', 'app/(group)/**/page.tsx'],
      })
      expect(buildResult.exitCode).toBe(0)
      expect(getTreeView(buildResult.cliOutput)).toMatchInlineSnapshot(`
       "Route (app)
       ┌ ○ /_not-found
       └ ○ /nested"
      `)
    })
  })

  describe('with-compile-error fixture', () => {
    const { next } = setupDebugBuildPaths('with-compile-error')

    it('should skip compilation of excluded routes with compile errors', async () => {
      // Build only the valid page, excluding the broken page
      const buildResult = await next.build({
        args: ['--debug-build-paths', 'app/valid/page.tsx'],
      })
      // Build should succeed because the broken page is not compiled
      expect(getTreeView(buildResult.cliOutput)).toMatchInlineSnapshot(`
       "Route (app)
       ┌ ○ /_not-found
       └ ○ /valid"
      `)
    })

    it('should fail compilation when route with compile error is included', async () => {
      // Build all app routes including the one with compile error
      const buildResult = await next.build({
        args: ['--debug-build-paths', 'app/**/page.tsx'],
      })
      // Build should fail due to compile error in broken/page.tsx
      expect(buildResult.exitCode).toBe(1)
      expect(buildResult.cliOutput).toMatch(/error|Error/)
    })
  })
})
