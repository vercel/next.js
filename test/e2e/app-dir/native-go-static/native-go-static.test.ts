import { nextTestSetup } from 'e2e-utils'
import type { AdapterOutputs } from 'next/dist/build/adapter/build-complete'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  fetchViaHTTP,
  findPort,
  initNextServerScript,
  killApp,
} from 'next-test-utils'

const buildEnv = { RELEASE_VERSION: 'build-version' }
const runtimeEnv = { RELEASE_VERSION: 'runtime-version' }
const dynamicRoutes = ['runtime', 'mixed', 'parameter']
const staticRoutes = ['version.txt', 'version-ts.txt']
const diagnostic =
  'Route segment config "dynamic" is not compatible with `nextConfig.cacheComponents`. Please remove it.'

// next start, standalone, and plain-file export have different local launch
// paths. Adapter coverage inspects packaged outputs because the deploy harness
// doesn't currently have a hosted runtime for the fixture's dynamic Go routes.
// @force-gate turbopack && start
describe('Go Route Handler static generation', () => {
  const { next } = nextTestSetup({ files: __dirname, skipStart: true })

  async function expectPrerender(response: Response, pathname: string) {
    expect(response.status).toBe(201)
    expect(response.headers.get('content-type')).toBe(
      'text/plain; charset=utf-8'
    )
    expect(response.headers.get('x-release-path')).toBe(pathname)
    expect(await response.text()).toBe('build-version|||')
  }

  async function withoutRoutes(routes: string[], run: () => Promise<void>) {
    for (const route of routes) {
      await next.renameFolder(`app/${route}`, route)
    }
    try {
      await run()
    } finally {
      for (const route of routes) {
        await next.renameFolder(route, `app/${route}`)
      }
    }
  }

  it('serves the build response while unmarked and ineligible Go handlers run on request', async () => {
    const build = await next.build({ env: buildEnv })
    expect(build.exitCode).toBe(0)
    const manifest = await next.readJSON('.next/prerender-manifest.json')
    for (const route of staticRoutes) {
      expect(manifest.routes[`/${route}`]).toMatchObject({
        dataRoute: null,
        initialRevalidateSeconds: false,
        initialStatus: 201,
      })
    }
    for (const route of ['/runtime', '/mixed', '/parameter/[id]']) {
      expect(manifest.routes[route]).toBeUndefined()
      expect(manifest.dynamicRoutes[route]).toBeUndefined()
    }

    await next.start({ skipBuild: true, env: runtimeEnv })
    try {
      for (const route of staticRoutes) {
        const path = `/${route}`
        const response = await next.fetch(`${path}?query=request`, {
          headers: { 'Accept-Language': 'fr', Cookie: 'release=request' },
        })
        await expectPrerender(response, path)
        const head = await next.fetch(path, { method: 'HEAD' })
        expect(head.status).toBe(201)
        expect(head.headers.get('x-release-path')).toBe(path)
        expect(await head.text()).toBe('')
      }
      const options = await next.fetch('/version.txt', { method: 'OPTIONS' })
      expect(options.status).toBe(204)
      expect(options.headers.get('allow')).toBe('GET, HEAD, OPTIONS')
      expect(
        (await next.fetch('/version.txt', { method: 'POST' })).status
      ).toBe(405)
      expect((await next.fetch('/mixed', { method: 'OPTIONS' })).status).toBe(
        202
      )
      for (const route of ['/runtime', '/mixed', '/parameter/example']) {
        expect(await (await next.fetch(route)).text()).toBe('runtime-version')
      }
    } finally {
      await next.stop()
    }
  })

  it('serves the Go snapshot from standalone output', async () => {
    expect(
      (
        await next.build({
          env: { ...buildEnv, GO_STATIC_OUTPUT: 'standalone' },
        })
      ).exitCode
    ).toBe(0)
    const port = await findPort()
    const { relativeAppDir } = await next.readJSON(
      '.next/required-server-files.json'
    )
    const server = await initNextServerScript(
      join(next.testDir, '.next/standalone', relativeAppDir, 'server.js'),
      /- Local:/,
      {
        ...process.env,
        ...runtimeEnv,
        PORT: String(port),
        HOSTNAME: '127.0.0.1',
      }
    )
    try {
      await expectPrerender(
        await fetchViaHTTP(`http://127.0.0.1:${port}`, '/version.txt'),
        '/version.txt'
      )
    } finally {
      await killApp(server)
    }
  })

  it('publishes the Go body and HTTP metadata as an adapter prerender', async () => {
    expect(
      (
        await next.build({
          env: { ...buildEnv, GO_STATIC_ADAPTER: '1' },
        })
      ).exitCode
    ).toBe(0)
    const {
      prerenders,
      appRoutes,
    }: Pick<AdapterOutputs, 'prerenders' | 'appRoutes'> = await next.readJSON(
      'adapter-outputs.json'
    )
    const go = prerenders.find((output) => output.pathname === '/version.txt')
    expect(go).toMatchObject({
      parentOutputId: '/version.txt',
      response: 'complete',
      compute: 'static',
      fallback: {
        initialStatus: 201,
        initialHeaders: {
          'content-type': 'text/plain; charset=utf-8',
          'x-release-path': '/version.txt',
        },
      },
    })
    expect(go!.config.bypassToken).toBeUndefined()
    expect(go!.config.bypassFor).toBeUndefined()
    expect(await readFile(go!.fallback!.filePath!, 'utf8')).toBe(
      'build-version|||'
    )
    expect(
      appRoutes.find((output) => output.pathname === '/runtime')!.filePath
    ).not.toBe(
      appRoutes.find((output) => output.pathname === '/version.txt')!.filePath
    )
  })

  it('exports the Go and TypeScript responses as plain files', async () => {
    await withoutRoutes(dynamicRoutes, async () => {
      expect(
        (
          await next.build({
            env: { ...buildEnv, GO_STATIC_OUTPUT: 'export' },
          })
        ).exitCode
      ).toBe(0)
      for (const route of staticRoutes) {
        expect(await next.readFile(`out/${route}`)).toBe('build-version|||')
      }
    })
  })

  it('reports a route that still needs a Go runtime in a static export', async () => {
    const result = await next.build({
      env: { ...buildEnv, GO_STATIC_OUTPUT: 'export' },
    })
    expect(result.exitCode).not.toBe(0)
    expect(result.cliOutput).toMatch(
      /Go Route Handler "[^"]+" requires a Go runtime and cannot be used with `output: "export"`/
    )
  })

  it('rejects proxy.go in a static export', async () => {
    await next.patchFile(
      'proxy.go',
      'package proxy\nimport "net/http"\nfunc Proxy(w http.ResponseWriter, r *http.Request) {}\n',
      async () => {
        const result = await next.build({
          env: {
            GO_STATIC_OUTPUT: 'export',
            TURBOPACK_GO: '/missing-go-toolchain',
          },
        })
        expect(result.exitCode).not.toBe(0)
        expect(result.cliOutput).toContain(
          '`proxy.go` requires a Go runtime and cannot be used with `output: "export"`'
        )
      }
    )
  })

  it('reports the same Cache Components diagnostic for Go and TypeScript', async () => {
    await withoutRoutes(['version-ts.txt'], async () => {
      const result = await next.build({
        env: { GO_STATIC_CACHE_COMPONENTS: '1' },
      })
      expect(result.exitCode).not.toBe(0)
      expect(result.cliOutput).toContain('route.go')
      expect(result.cliOutput).toContain(diagnostic)
    })
    await withoutRoutes(['version.txt', 'mixed', 'parameter'], async () => {
      const result = await next.build({
        env: { GO_STATIC_CACHE_COMPONENTS: '1' },
      })
      expect(result.exitCode).not.toBe(0)
      expect(result.cliOutput).toContain('route.ts')
      expect(result.cliOutput).toContain(diagnostic)
    })
    await withoutRoutes([...staticRoutes, 'mixed', 'parameter'], async () => {
      const result = await next.build({
        env: { ...buildEnv, GO_STATIC_CACHE_COMPONENTS: '1' },
      })
      expect(result.exitCode).toBe(0)
      const manifest = await next.readJSON('.next/prerender-manifest.json')
      expect(manifest.routes['/runtime']).toBeUndefined()
      await next.start({
        skipBuild: true,
        env: { ...runtimeEnv, GO_STATIC_CACHE_COMPONENTS: '1' },
      })
      try {
        expect(await (await next.fetch('/runtime')).text()).toBe(
          'runtime-version'
        )
      } finally {
        await next.stop()
      }
    })
  })
})
