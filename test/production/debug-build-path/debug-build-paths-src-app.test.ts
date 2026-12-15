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
  })
})
