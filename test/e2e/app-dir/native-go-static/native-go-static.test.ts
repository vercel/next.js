import { FileRef, nextTestSetup } from 'e2e-utils'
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
const staticRoutes = ['version.txt', 'version-ts.txt']
const diagnostic =
  'Route segment config "dynamic" is not compatible with `nextConfig.cacheComponents`. Please remove it.'

function fixtureFile(path: string) {
  return new FileRef(join(__dirname, path))
}

function fixtureFiles(...routes: string[]) {
  return {
    'next.config.ts': fixtureFile('next.config.ts'),
    'tsconfig.json': fixtureFile('tsconfig.json'),
    'go.mod': fixtureFile('go.mod'),
    'app/layout.tsx': fixtureFile('app/layout.tsx'),
    'app/page.tsx': fixtureFile('app/page.tsx'),
    ...Object.fromEntries(
      routes.map((route) => {
        const path = `app/${route}`
        return [path, fixtureFile(path)]
      })
    ),
  }
}

async function expectPrerender(response: Response, pathname: string) {
  expect(response.status).toBe(201)
  expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8')
  expect(response.headers.get('x-release-path')).toBe(pathname)
  expect(await response.text()).toBe('build-version|||')
}

// next start, standalone, and plain-file export have different local launch
// paths. Adapter coverage inspects packaged outputs because the deploy harness
// doesn't currently have a hosted runtime for the fixture's dynamic Go routes.
// @force-gate turbopack && start
describe('Go Route Handler static generation', () => {
  describe('next start', () => {
    const { next } = nextTestSetup({
      files: fixtureFiles(...staticRoutes, 'runtime', 'mixed', 'parameter'),
      env: buildEnv,
      skipStart: true,
    })

    it('serves the build response while unmarked and ineligible Go handlers run on request', async () => {
      expect((await next.build()).exitCode).toBe(0)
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
    })
  })

  describe('standalone output', () => {
    const { next } = nextTestSetup({
      files: fixtureFiles('version.txt', 'runtime'),
      env: { ...buildEnv, GO_STATIC_OUTPUT: 'standalone' },
      skipStart: true,
    })

    it('serves the Go snapshot', async () => {
      expect((await next.build()).exitCode).toBe(0)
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
  })

  describe('adapter output', () => {
    const { next } = nextTestSetup({
      files: {
        ...fixtureFiles('version.txt', 'runtime'),
        'capture-adapter.mjs': fixtureFile('capture-adapter.mjs'),
      },
      env: { ...buildEnv, GO_STATIC_ADAPTER: '1' },
      skipStart: true,
    })

    it('publishes the Go body and HTTP metadata as an adapter prerender', async () => {
      expect((await next.build()).exitCode).toBe(0)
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
  })

  describe('static export', () => {
    describe('with prerenderable routes', () => {
      const { next } = nextTestSetup({
        files: fixtureFiles(...staticRoutes),
        env: { ...buildEnv, GO_STATIC_OUTPUT: 'export' },
        skipStart: true,
      })

      it('exports the Go and TypeScript responses as plain files', async () => {
        expect((await next.build()).exitCode).toBe(0)
        for (const route of staticRoutes) {
          expect(await next.readFile(`out/${route}`)).toBe('build-version|||')
        }
      })
    })

    describe('with a route that needs Go at runtime', () => {
      const { next } = nextTestSetup({
        files: fixtureFiles('runtime'),
        env: { ...buildEnv, GO_STATIC_OUTPUT: 'export' },
        skipStart: true,
      })

      it('reports that the handler cannot be exported', async () => {
        const result = await next.build()
        expect(result.exitCode).not.toBe(0)
        expect(result.cliOutput).toContain(
          'Go Route Handler "/runtime" requires a Go runtime and cannot be used with `output: "export"`'
        )
      })
    })

    describe('with proxy.go', () => {
      const { next } = nextTestSetup({
        files: {
          ...fixtureFiles(),
          'proxy.go': fixtureFile('fixtures/proxy.go'),
        },
        env: {
          GO_STATIC_OUTPUT: 'export',
          TURBOPACK_GO: '/missing-go-toolchain',
        },
        skipStart: true,
      })

      it('reports that the proxy cannot be exported', async () => {
        const result = await next.build()
        expect(result.exitCode).not.toBe(0)
        expect(result.cliOutput).toContain(
          '`proxy.go` requires a Go runtime and cannot be used with `output: "export"`'
        )
      })
    })
  })

  describe('with Cache Components enabled', () => {
    describe.each([
      { language: 'Go', route: 'version.txt', extension: 'go' },
      { language: 'TypeScript', route: 'version-ts.txt', extension: 'ts' },
    ])(
      '$language Route Handler with segment config',
      ({ route, extension }) => {
        const { next } = nextTestSetup({
          files: fixtureFiles(route),
          env: { GO_STATIC_CACHE_COMPONENTS: '1' },
          skipStart: true,
        })

        it('reports the unsupported dynamic config', async () => {
          const result = await next.build()
          expect(result.exitCode).not.toBe(0)
          expect(result.cliOutput).toContain(`${route}/route.${extension}`)
          expect(result.cliOutput).toContain(diagnostic)
        })
      }
    )

    describe('with an unmarked Go handler', () => {
      const { next } = nextTestSetup({
        files: fixtureFiles('runtime'),
        env: { ...buildEnv, GO_STATIC_CACHE_COMPONENTS: '1' },
        skipStart: true,
      })

      it('runs the Go handler on request', async () => {
        expect((await next.build()).exitCode).toBe(0)
        const manifest = await next.readJSON('.next/prerender-manifest.json')
        expect(manifest.routes['/runtime']).toBeUndefined()
        await next.start({ skipBuild: true, env: runtimeEnv })
        expect(await (await next.fetch('/runtime')).text()).toBe(
          'runtime-version'
        )
      })
    })
  })
})
