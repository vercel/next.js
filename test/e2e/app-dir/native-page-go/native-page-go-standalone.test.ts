import { nextTestSetup } from 'e2e-utils'
import { findPort, initNextServerScript, killApp } from 'next-test-utils'
import { promises as fs } from 'fs'
import { join } from 'path'

// Standalone output is a self-hosted production build. Per-page Go worker
// descriptors + executables must be copied into the standalone artifact:
// the renderer reads them by path at request time.
// @force-gate turbopack && start && !deploy
describe('native-page-go with standalone output', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  it('runs page.go from .next/standalone/server.js', async () => {
    await next.patchFile('next.config.ts', (config) =>
      config.replace('experimental:', "output: 'standalone',\n  experimental:")
    )
    const result = await next.build()
    expect(result.exitCode).toBe(0)
    expect(result.cliOutput).not.toContain('Failed to copy traced files')

    const descriptor = JSON.parse(
      await next.readFile('.next/standalone/.next/server/app/go.native.json')
    )
    expect(descriptor.kind).toBe('page')
    const metadata = await fs.stat(
      join(
        next.testDir,
        '.next/standalone/.next/server',
        descriptor.executable
      )
    )
    if (process.platform !== 'win32') expect(metadata.mode & 0o111).not.toBe(0)

    // The standalone server must not fall back to the original build output.
    await next.renameFolder('.next/standalone', 'standalone')
    await next.renameFolder('.next', '.next-original')

    const port = await findPort()
    const server = await initNextServerScript(
      join(next.testDir, 'standalone/server.js'),
      /- Local:/,
      {
        ...process.env,
        PORT: String(port),
        HOSTNAME: '127.0.0.1',
        TURBOPACK_GO: '/missing-go-toolchain',
      },
      undefined,
      { cwd: next.testDir }
    )
    try {
      const origin = `http://127.0.0.1:${port}`
      const response = await fetch(origin + '/go/standalone-id?q=yes', {
        headers: { 'x-go-page': 'standalone' },
      })
      expect(response.status).toBe(200)
      const html = await response.text()
      expect(html).toContain('data-tsx-root="layout"')
      expect(html).toContain('data-go-page="dynamic"')
      expect(html).toContain('id:standalone-id')
    } finally {
      await killApp(server)
    }
  }, 300_000)
})
