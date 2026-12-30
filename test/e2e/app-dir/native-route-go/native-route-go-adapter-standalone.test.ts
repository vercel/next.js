import { nextTestSetup } from 'e2e-utils'
import {
  fetchViaHTTP,
  findPort,
  initNextServerScript,
  killApp,
} from 'next-test-utils'
import { promises as fs } from 'fs'
import { join } from 'path'
import { expectAutomaticMethods } from '../native-route-go-utils'

// Standalone output is a self-hosted production build.
// @force-gate turbopack && start
describe('native-route-go with standalone output', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  it('serves Go routes from .next/standalone/server.js without a Go toolchain', async () => {
    await next.patchFile('next.config.ts', (config) =>
      config.replace('experimental:', "output: 'standalone',\n  experimental:")
    )
    // Package initialization needs runtime configuration, which is absent during the build.
    await next.patchFile('app/(group)/native/[id]/route.go', (source) =>
      source.replace(
        'func init() {',
        `func init() {
\tif os.Getenv("NATIVE_ROUTE_RUNTIME_ONLY") == "" {
\t\tpanic("NATIVE_ROUTE_RUNTIME_ONLY is not set")
\t}`
      )
    )
    const result = await next.build({ env: { NATIVE_ROUTE_RUNTIME_ONLY: '' } })
    expect(result.exitCode).toBe(0)
    expect(result.cliOutput).not.toContain('Failed to copy traced files')

    const standaloneDir = join(next.testDir, '.next/standalone')
    const manifest = await next.readJSON(
      '.next/standalone/.next/server/app-paths-manifest.json'
    )
    const entry = manifest['/(group)/native/[id]/route']
    expect(entry).toMatch(/\.native\.json$/)
    const descriptor = JSON.parse(
      await fs.readFile(join(standaloneDir, '.next/server', entry), 'utf8')
    )
    const metadata = await fs.stat(
      join(standaloneDir, '.next/server', descriptor.executable)
    )
    if (process.platform !== 'win32') expect(metadata.mode & 0o111).not.toBe(0)

    // The standalone server must not fall back to the original build output.
    await next.renameFolder('.next/standalone', 'standalone')
    await next.renameFolder('.next', '.next-original')

    const port = await findPort()
    let output = ''
    const server = await initNextServerScript(
      join(next.testDir, 'standalone/server.js'),
      /- Local:/,
      {
        ...process.env,
        PORT: String(port),
        HOSTNAME: '127.0.0.1',
        TURBOPACK_GO: '/missing-go-toolchain',
        NATIVE_ROUTE_RUNTIME_ONLY: '1',
      },
      undefined,
      {
        cwd: next.testDir,
        onStdout: (message) => (output += message),
        onStderr: (message) => (output += message),
      }
    )
    try {
      const origin = `http://127.0.0.1:${port}`
      const response = await fetchViaHTTP(origin, '/native/standalone')
      expect(response.status).toBe(201)
      expect(response.headers.get('x-native-route')).toBe('yes')
      expect(await response.json()).toMatchObject({
        id: 'standalone',
        sibling: 'sibling-v1',
        embedded: expect.any(String),
        proxy: '1',
      })

      const rewritten = await fetchViaHTTP(origin, '/alias')
      expect(rewritten.status).toBe(201)
      expect((await rewritten.json()).id).toBe('123')

      await expectAutomaticMethods((method) =>
        fetchViaHTTP(origin, '/methods', undefined, { method })
      )

      const js = await fetchViaHTTP(origin, '/js')
      expect(js.status).toBe(200)
    } finally {
      await killApp(server)
    }
    expect(output).not.toContain('Error')
  })
})
