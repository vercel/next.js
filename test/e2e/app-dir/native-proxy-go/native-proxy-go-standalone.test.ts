import { nextTestSetup } from 'e2e-utils'
import { findPort, initNextServerScript, killApp } from 'next-test-utils'
import { promises as fs } from 'fs'
import { join } from 'path'

// Standalone output is a self-hosted production build.
// @force-gate turbopack && start
describe('native-proxy-go with standalone output', () => {
  const { next } = nextTestSetup({
    files: join(__dirname, 'src-fixture'),
    skipStart: true,
  })

  it('runs proxy.go and Go handlers from .next/standalone/server.js', async () => {
    await next.patchFile('next.config.ts', (config) =>
      config.replace('experimental:', "output: 'standalone',\n  experimental:")
    )
    const result = await next.build()
    expect(result.exitCode).toBe(0)
    expect(result.cliOutput).not.toContain('Failed to copy traced files')

    const functions = await next.readJSON(
      '.next/standalone/.next/server/functions-config-manifest.json'
    )
    const proxy = functions.functions['/_middleware']
    expect(proxy).toMatchObject({ runtime: 'go' })
    const descriptor = JSON.parse(
      await next.readFile(`.next/standalone/.next/server/${proxy.nativeEntry}`)
    )
    const metadata = await fs.stat(
      join(next.testDir, '.next/standalone/.next/server', descriptor.executable)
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
      expect((await fetch(`${origin}/`)).headers.get('x-src-proxy')).toBe('yes')

      const native = await fetch(`${origin}/native-proxy/native`)
      expect(native.status).toBe(200)
      expect(native.headers.get('x-src-proxy')).toBe('yes')
      expect(await native.text()).toBe('native handler: ')

      const rewritten = await fetch(`${origin}/native-proxy/rewrite`)
      expect(rewritten.status).toBe(200)
      expect(await rewritten.text()).toBe('native handler: proxy')

      const body = JSON.stringify({ message: 'standalone body' })
      const posted = await fetch(`${origin}/native-proxy/native?override=1`, {
        method: 'POST',
        body,
      })
      expect(posted.status).toBe(200)
      expect(await posted.json()).toEqual({ method: 'POST', body })
    } finally {
      await killApp(server)
    }
  })
})
