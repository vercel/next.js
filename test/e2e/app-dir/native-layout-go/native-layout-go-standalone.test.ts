import { nextTestSetup } from 'e2e-utils'
import { findPort, initNextServerScript, killApp } from 'next-test-utils'
import { promises as fs } from 'fs'
import { join } from 'path'

// Standalone output is a self-hosted production build. The Go layout worker
// (descriptor + executable) must be copied into the standalone artifact:
// the renderer reads the descriptor by path at request time.
// @force-gate turbopack && start && !cacheComponents && !deploy
describe('native-layout-go with standalone output', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  it('runs layout.go from .next/standalone/server.js', async () => {
    await next.patchFile('next.config.ts', (config) =>
      config.replace('experimental:', "output: 'standalone',\n  experimental:")
    )
    const result = await next.build()
    expect(result.exitCode).toBe(0)
    expect(result.cliOutput).not.toContain('Failed to copy traced files')

    const descriptor = JSON.parse(
      await next.readFile('.next/standalone/.next/server/go-layout.native.json')
    )
    expect(descriptor.kind).toBe('layout')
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
      const response = await fetch(origin + '/', {
        headers: {
          'x-go-layout': 'standalone',
          cookie: 'go_layout_cookie=from-cookie',
        },
      })
      expect(response.status).toBe(200)
      const html = await response.text()
      expect(html).toContain('data-go-layout')
      expect(html).toContain('go-header:standalone')
      expect(html).toContain('TS Page')
    } finally {
      await killApp(server)
    }
  }, 300_000)
})
