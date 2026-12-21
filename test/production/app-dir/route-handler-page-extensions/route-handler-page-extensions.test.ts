import type { ChildProcess } from 'node:child_process'
import path from 'node:path'
import fs from 'fs-extra'
import { nextTestSetup } from 'e2e-utils'
import {
  fetchViaHTTP,
  findPort,
  initNextServerScript,
  killApp,
} from 'next-test-utils'

const MANIFEST_PATHS = [
  'app/api/test/route_client-reference-manifest.js',
  'app/api/cached/route_client-reference-manifest.js',
  'app/(group)/grouped/route_client-reference-manifest.js',
]

describe('route-handler-page-extensions', () => {
  const { next, skipped } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    skipDeployment: true,
  })
  if (skipped) return

  let buildOutput: string
  let serverManifestExists: Record<string, boolean>
  let standaloneDir: string
  let server: ChildProcess
  let port: number

  beforeAll(async () => {
    const { exitCode, cliOutput } = await next.build()
    if (exitCode !== 0) {
      throw new Error(`Fixture build failed with exit code ${exitCode}`)
    }
    buildOutput = cliOutput

    serverManifestExists = Object.fromEntries(
      MANIFEST_PATHS.map((manifestRelativePath) => [
        manifestRelativePath,
        fs.existsSync(
          path.join(next.testDir, '.next/server', manifestRelativePath)
        ),
      ])
    )

    standaloneDir = path.join(next.testDir, 'standalone')
    await fs.move(path.join(next.testDir, '.next/standalone'), standaloneDir)
    await fs.copy(
      path.join(next.testDir, '.next/static'),
      path.join(standaloneDir, '.next/static')
    )
    for (const file of await fs.readdir(next.testDir)) {
      if (file !== 'standalone') {
        await fs.remove(path.join(next.testDir, file))
      }
    }

    port = await findPort()
    server = await initNextServerScript(
      path.join(standaloneDir, 'server.js'),
      /- Local:/,
      {
        ...process.env,
        PORT: String(port),
        HOSTNAME: '127.0.0.1',
      },
      undefined,
      { cwd: standaloneDir }
    )
  })

  afterAll(async () => {
    if (server) await killApp(server)
  })

  it('should not warn about missing route client reference manifests', () => {
    expect(buildOutput).not.toContain('Failed to copy traced files')
    expect(buildOutput).not.toContain('ENOENT')
  })

  it.each(MANIFEST_PATHS)(
    'should emit and trace %s',
    (manifestRelativePath) => {
      const standaloneManifest = path.join(
        standaloneDir,
        '.next/server',
        manifestRelativePath
      )

      expect(serverManifestExists[manifestRelativePath]).toBe(true)
      expect(fs.existsSync(standaloneManifest)).toBe(true)
    }
  )

  it('should serve route handlers and pages from the standalone server', async () => {
    const testRes = await fetchViaHTTP(port, '/api/test')
    expect(testRes.status).toBe(200)
    expect(await testRes.json()).toEqual({ message: 'hello' })

    const pageRes = await fetchViaHTTP(port, '/')
    expect(pageRes.status).toBe(200)
    expect(await pageRes.text()).toContain('hello world')
  })

  it("should execute 'use cache' helpers in custom-extension route handlers via standalone server", async () => {
    const cachedRes1 = await fetchViaHTTP(port, '/api/cached')
    expect(cachedRes1.status).toBe(200)
    const cachedBody1 = await cachedRes1.json()
    expect(typeof cachedBody1.first).toBe('number')
    expect(cachedBody1.first).toBe(cachedBody1.second)

    const cachedRes2 = await fetchViaHTTP(port, '/api/cached')
    expect(cachedRes2.status).toBe(200)
    const cachedBody2 = await cachedRes2.json()
    expect(cachedBody2.first).toBe(cachedBody1.first)

    const groupedRes1 = await fetchViaHTTP(port, '/grouped')
    expect(groupedRes1.status).toBe(200)
    const groupedBody1 = await groupedRes1.json()
    expect(groupedBody1.label).toBe('grouped')
    expect(typeof groupedBody1.value).toBe('number')

    const groupedRes2 = await fetchViaHTTP(port, '/grouped')
    expect(groupedRes2.status).toBe(200)
    const groupedBody2 = await groupedRes2.json()
    expect(groupedBody2.label).toBe('grouped')
    expect(groupedBody2.value).toBe(groupedBody1.value)
  })
})
