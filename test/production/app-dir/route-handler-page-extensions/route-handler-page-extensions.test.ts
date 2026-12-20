import fs from 'node:fs'
import path from 'node:path'
import { nextTestSetup } from 'e2e-utils'

describe('route-handler-page-extensions', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('should not warn about missing route client reference manifests', () => {
    expect(next.cliOutput).not.toContain('Failed to copy traced files')
    expect(next.cliOutput).not.toContain('ENOENT')
  })

  it.each([
    'app/api/test/route_client-reference-manifest.js',
    'app/(group)/grouped/route_client-reference-manifest.js',
  ])('should emit and trace %s', (manifestRelativePath) => {
    const serverManifest = path.join(
      next.testDir,
      '.next/server',
      manifestRelativePath
    )
    const standaloneManifest = path.join(
      next.testDir,
      '.next/standalone/.next/server',
      manifestRelativePath
    )

    expect(fs.existsSync(serverManifest)).toBe(true)
    expect(fs.existsSync(standaloneManifest)).toBe(true)
  })

  it('should serve route handlers and pages with custom pageExtensions', async () => {
    const testRes = await next.fetch('/api/test')
    expect(testRes.status).toBe(200)
    expect(await testRes.json()).toEqual({ message: 'hello' })

    const groupedRes = await next.fetch('/grouped')
    expect(groupedRes.status).toBe(200)
    expect(await groupedRes.json()).toEqual({ message: 'grouped' })

    const pageRes = await next.fetch('/')
    expect(pageRes.status).toBe(200)
    expect(await pageRes.text()).toContain('hello world')
  })
})
