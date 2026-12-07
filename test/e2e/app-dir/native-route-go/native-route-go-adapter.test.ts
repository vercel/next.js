import { isNextStart, nextTestSetup } from 'e2e-utils'
import {
  fetchViaHTTP,
  findPort,
  initNextServerScript,
  killApp,
  retry,
} from 'next-test-utils'
import { request, type IncomingMessage } from 'http'
import { once } from 'events'
import { promises as fs } from 'fs'
import { dirname, join, relative } from 'path'
import { tmpdir } from 'os'
import { spawn } from 'child_process'
import { createHash } from 'crypto'
import type { AdapterOutput, NextAdapter } from 'next'
import { resolveRoutes } from '../../../../packages/next-routing/src'
import {
  expectAutomaticMethods,
  expectExplicitMethods,
  expectParameterParity,
  setupNativeGoRouteTest,
} from '../native-route-go-utils'
import matchedPathCases from './matched-path-cases.json'

if (isNextStart) {
  // Vercel provisions Go only when the adapter is enabled.
  // @force-gate turbopack && (!vercel || adapter)
  describe('native-route-go', () => {
    const { next } = setupNativeGoRouteTest(__dirname)

    // This exercises host builds and standalone execution of packaged servers.
    it('emits standalone Go adapter outputs alongside existing Node outputs', async () => {
      await next.stop()
      await next.patchFile('next.config.ts', (config) =>
        config.replace(
          'experimental:',
          `basePath: '/adapter-base',\n  adapterPath: ${JSON.stringify(join(next.testDir, 'capture-adapter.mjs'))},\n  experimental:`
        )
      )
      // These outputs share one executable, but the adapter selects and
      // authorizes an output before invoking its process.
      const additionalRoutes = Array.from(
        { length: 32 },
        (_, index) => `app/large-route-table/route-${index}`
      )
      // One corpus crosses both implementations: next-api must accept these
      // IDs at build time, and the emitted Go selector must select that same
      // handler for its own ID and each supported header spelling below.
      additionalRoutes.push(
        ...matchedPathCases.accepted.map(({ id }) => `app${id}`)
      )
      for (const directory of [
        'app/catch/static',
        'app/catch/[id]',
        'app/adapter-optional/fixed',
        ...additionalRoutes,
      ]) {
        await next.patchFile(
          `${directory}/route.go`,
          `package route

import (
\t"encoding/json"
\t"net/http"
)

func GET(w http.ResponseWriter, r *http.Request) {
\tjson.NewEncoder(w).Encode(map[string]string{"route": ${JSON.stringify(directory)}, "id": r.PathValue("id")})
}
`
        )
      }
      // A root route.go, which x-matched-path names as / (or /index). It
      // replaces the root page, since both cannot serve /.
      await next.deleteFile('app/page.tsx')
      await next.patchFile(
        'app/route.go',
        `package route

import (
\t"encoding/json"
\t"net/http"
)

func GET(w http.ResponseWriter, r *http.Request) {
\tjson.NewEncoder(w).Encode(map[string]string{"route": "app"})
}
`
      )
      // A route below app/internal is only importable from below app, so the
      // shared executable must still reach it. It imports app/internal too.
      await next.patchFile(
        'app/internal/health/route.go',
        `package route

import (
\t"encoding/json"
\t"net/http"

\t"example.com/native-route/app/internal/visibility"
)

func GET(w http.ResponseWriter, r *http.Request) {
\tjson.NewEncoder(w).Encode(map[string]string{"route": "app/internal/health", "visibility": visibility.Name})
}
`
      )
      const result = await next.build()
      expect(result.exitCode).toBe(0)

      const context: Parameters<NextAdapter['onBuildComplete']>[0] =
        await next.readJSON('go-adapter-output.json')
      const goOutputs = context.outputs.appRoutes.filter(
        (output) => output.runtime === 'go'
      )
      const nodeOutput = context.outputs.appRoutes.find(
        (output) => output.pathname === '/adapter-base/js'
      )!
      expect(nodeOutput.runtime).toBe('nodejs')
      expect(nodeOutput.filePath).toMatch(/\.js$/)
      expect(context.outputs.staticFiles).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            pathname: '/adapter-base/legacy',
            type: 'STATIC_FILE',
            filePath: expect.stringMatching(/\.html$/),
          }),
        ])
      )
      expect(
        context.outputs.pages.every((output) => output.runtime === 'nodejs')
      ).toBe(true)
      expect(goOutputs.map((output) => output.pathname).sort()).toEqual(
        [
          '/adapter-base',
          '/adapter-base/adapter-optional/[[...slug]]',
          '/adapter-base/adapter-optional/fixed',
          '/adapter-base/adapter-special/café a 100%',
          '/adapter-base/adapter-static',
          '/adapter-base/catch/[...slug]',
          '/adapter-base/catch/[id]',
          '/adapter-base/catch/static',
          '/adapter-base/explicit-methods',
          '/adapter-base/internal/health',
          '/adapter-base/lifecycle',
          '/adapter-base/methods',
          '/adapter-base/native/[id]',
          ...additionalRoutes.map(
            (directory) => `/adapter-base${directory.slice(3)}`
          ),
        ].sort()
      )
      // Every Go route output shares one executable, with identical assets,
      // while keeping its own route identity.
      expect(new Set(goOutputs.map((output) => output.filePath)).size).toBe(1)
      expect(new Set(goOutputs.map((output) => output.id)).size).toBe(
        goOutputs.length
      )
      for (const output of goOutputs) {
        expect(output.assets).toEqual(goOutputs[0].assets)
        expect(output.assetsHashes).toEqual(goOutputs[0].assetsHashes)
      }
      for (const output of goOutputs) {
        expect(output.type).toBe('APP_ROUTE')
        // Go changes the runtime value without adding producer metadata keys.
        expect(Object.keys(output).sort()).toEqual(
          Object.keys(nodeOutput).sort()
        )
        expect(output).not.toHaveProperty('sourceFile')
        expect(output).not.toHaveProperty('target')
        expect(output.filePath).not.toMatch(/\.native\.json$/)
        expect(Object.values(output.assets)).not.toContain(output.filePath)
        expect(
          Object.values(output.assets).some((file) =>
            file.replace(/\\/g, '/').includes('/node_modules/next/')
          )
        ).toBe(false)
        const executable = await fs.readFile(output.filePath)
        const entryHash = createHash('sha256')
          .update(context.config.outputHashSalt || '')
          .update('file:')
          .update(executable)
          .digest('hex')
        expect(
          output.assetsHashes[
            relative(context.repoRoot, output.filePath).replace(/\\/g, '/')
          ]
        ).toBe(entryHash)
        for (const [destination, file] of Object.entries(output.assets)) {
          expect(output.assetsHashes[destination]).toBe(
            createHash('sha256')
              .update(context.config.outputHashSalt || '')
              .update('file:')
              .update(await fs.readFile(file))
              .digest('hex')
          )
        }
      }

      const nativeOutput = goOutputs.find(
        (output) => output.pathname === '/adapter-base/native/[id]'
      )!
      expect(nativeOutput.sourcePage).toBe('/(group)/native/[id]/route')
      expect(nativeOutput.id).toBe('/native/[id]')
      expect(nativeOutput.config).toEqual({})
      expect(
        context.outputs.appPages.some(
          (output) => output.sourcePage === nativeOutput.sourcePage
        )
      ).toBe(false)

      async function withStandaloneRoute<T>(
        output: AdapterOutput['APP_ROUTE'],
        run: (
          fetchOutput: (
            path: string,
            options?: RequestInit
          ) => ReturnType<typeof fetchViaHTTP>,
          port: number
        ) => Promise<T>
      ) {
        const directory = await fs.mkdtemp(join(tmpdir(), 'go-adapter-route-'))
        let child: ReturnType<typeof spawn> | undefined
        let closed: Promise<void> | undefined
        try {
          for (const [destination, source] of Object.entries(output.assets)) {
            const file = join(directory, destination)
            await fs.mkdir(dirname(file), { recursive: true })
            await fs.copyFile(source, file)
          }
          const executable = join(
            directory,
            process.platform === 'win32' ? 'user-server.exe' : 'user-server'
          )
          await fs.copyFile(output.filePath, executable)
          await fs.chmod(executable, 0o755)
          const port = await findPort()
          const env: NodeJS.ProcessEnv = {
            ...process.env,
            PORT: String(port),
          }
          delete env.__NEXT_GO_TOKEN
          child = spawn(executable, [], {
            cwd: directory,
            env,
            // Adapter servers must not depend on a parent-owned stdin pipe.
            stdio: ['ignore', 'pipe', 'pipe'],
          })
          closed = new Promise((resolve) =>
            child!.once('close', () => resolve())
          )
          let failure: Error | undefined
          child.once('error', (error) => {
            failure = error
          })
          let stderr = ''
          child.stderr?.on('data', (chunk) => {
            stderr += chunk.toString()
          })
          await retry(async () => {
            if (failure) throw failure
            if (child!.exitCode !== null) {
              throw new Error(`Adapter server exited: ${stderr}`)
            }
            const response = await fetchViaHTTP(
              `http://127.0.0.1:${port}`,
              '/unmatched-readiness'
            )
            expect(response.status).toBe(404)
          })
          return await run((path, options) => {
            const headers = new Headers(options?.headers)
            headers.set(
              'x-matched-path',
              Buffer.from(output.id).toString('latin1')
            )
            return fetchViaHTTP(`http://127.0.0.1:${port}`, path, undefined, {
              ...options,
              headers,
            })
          }, port)
        } finally {
          if (child) {
            child.kill()
            await closed
          }
          await fs.rm(directory, { recursive: true, force: true })
        }
      }

      await withStandaloneRoute(nativeOutput, async (fetchOutput, port) => {
        const response = await fetchOutput(
          '/adapter-base/native/a%20b?key=one&key=two',
          {
            method: 'POST',
            body: 'adapter request body',
            headers: {
              'x-next-internal-go-token': 'forged',
            },
          }
        )
        expect(response.status).toBe(201)
        expect(response.headers.get('x-handled-by')).toBe('POST')
        expect(await response.json()).toMatchObject({
          id: 'a b',
          method: 'POST',
          query: 'key=one&key=two',
          body: 'adapter request body',
          sibling: 'sibling-v1',
          dependency: 'transitive-v1',
          embedded: 'embedded-v1',
          proxy: '',
          privateMetadata: false,
        })
        expect(response.headers.get('set-cookie')).toContain('first=1')
        expect(response.headers.get('set-cookie')).toContain('second=2')
        await expectParameterParity('/adapter-base/native/[id]', fetchOutput)
        const options = await fetchOutput('/adapter-base/native/options', {
          method: 'OPTIONS',
        })
        expect(options.status).toBe(204)
        expect(options.headers.get('allow')).toBe('GET, HEAD, OPTIONS, POST')
        // The emitted adapter must also ignore DELETE from helper.go.
        expect(
          (
            await fetchOutput('/adapter-base/native/method', {
              method: 'DELETE',
            })
          ).status
        ).toBe(405)
        const origin = `http://127.0.0.1:${port}`
        const stream = await new Promise<IncomingMessage>((resolve, reject) => {
          const req = request(
            `${origin}/adapter-base/native/stream?stream=1`,
            {
              headers: { 'x-matched-path': nativeOutput.id },
              signal: AbortSignal.timeout(10_000),
            },
            resolve
          )
          req.on('error', reject)
          req.end()
        })
        try {
          // The first handler flushes a chunk and waits for cancellation. The same
          // process must serve another output before this response finishes.
          const [chunk] = await once(stream, 'data')
          expect(stream.statusCode).toBe(200)
          expect(chunk.toString()).toBe('first')

          const other = await fetchViaHTTP(
            origin,
            '/adapter-base/catch/static',
            undefined,
            {
              headers: { 'x-matched-path': '/catch/static' },
              signal: AbortSignal.timeout(10_000),
            }
          )
          expect(other.status).toBe(200)
          expect(await other.json()).toMatchObject({
            route: 'app/catch/static',
          })
          expect(stream.complete).toBe(false)
          expect(stream.destroyed).toBe(false)
        } finally {
          stream.destroy()
        }
      })
      for (const [id, path, expected] of [
        [
          '/catch/static',
          '/adapter-base/catch/static',
          { route: 'app/catch/static' },
        ],
        [
          '/catch/[id]',
          '/adapter-base/catch/one',
          { route: 'app/catch/[id]', id: 'one' },
        ],
        [
          '/catch/[id]',
          '/adapter-base/catch/a%2Fb',
          { route: 'app/catch/[id]', id: 'a/b' },
        ],
        [
          '/catch/[...slug]',
          '/adapter-base/catch/static/two',
          ['static', 'two'],
        ],
        ['/catch/[...slug]', '/adapter-base/catch/one/two', ['one', 'two']],
        [
          '/adapter-optional/fixed',
          '/adapter-base/adapter-optional/fixed',
          { route: 'app/adapter-optional/fixed' },
        ],
        [
          '/adapter-optional/[[...slug]]',
          '/adapter-base/adapter-optional/fixed/two',
          { params: ['fixed', 'two'] },
        ],
        [
          '/adapter-optional/[[...slug]]',
          '/adapter-base/adapter-optional',
          { params: null },
        ],
        ['/native/[id]', '/adapter-base/native/one', { id: 'one' }],
        ['/', '/adapter-base', { route: 'app' }],
        [
          '/internal/health',
          '/adapter-base/internal/health',
          { route: 'app/internal/health', visibility: 'app-internal' },
        ],
      ] as const) {
        await withStandaloneRoute(
          goOutputs.find((output) => output.id === id)!,
          async (fetchOutput) => {
            const response = await fetchOutput(path)
            expect(response.status).toBeLessThan(300)
            const body = await response.json()
            if (Array.isArray(expected)) {
              expect(body).toEqual(expected)
            } else {
              expect(body).toMatchObject(expected)
            }
          }
        )
      }
      await withStandaloneRoute(nativeOutput, async (fetchOutput) => {
        // A dynamic handler still needs its destination pathname to get params.
        for (const path of [
          '/adapter-base',
          '/adapter-base/catch/static',
          '/adapter-base/native',
          '/adapter-base/native/one/two',
          '/adapter-base/js',
        ]) {
          expect((await fetchOutput(path)).status).toBe(404)
        }
        expect((await fetchOutput('/adapter-base/native/%FF')).status).toBe(400)
      })
      // One process serves every Go output and selects
      // each request's output from x-matched-path, which the platform sets
      // from its routing decision and clients cannot set (Vercel's proxy drops
      // client values). It is read as the Next.js server reads it: the
      // pathname's UTF-8 bytes without basePath, not percent-encoded, with
      // /index read as /.
      await withStandaloneRoute(
        nativeOutput,
        // Send raw header values to exercise the executable directly.
        async (_fetchOutput, port) => {
          const invoke = (path: string, matched?: string | readonly string[]) =>
            fetchViaHTTP(`http://127.0.0.1:${port}`, path, undefined, {
              headers: {
                ...(matched === undefined
                  ? {}
                  : {
                      // Send the UTF-8 bytes, as the platform does.
                      'x-matched-path': (typeof matched === 'string'
                        ? [matched]
                        : matched
                      )
                        .map((value) =>
                          Buffer.from(value, 'utf8').toString('latin1')
                        )
                        .join(', '),
                    }),
                // Client-supplied private metadata never selects an output.
                'x-next-internal-go-token': 'forged',
              },
            })
          for (const { id, path, headers } of matchedPathCases.accepted) {
            expect(goOutputs.find((output) => output.id === id)).toBeDefined()
            for (const header of headers) {
              const response = await invoke(`/adapter-base${path}`, header)
              expect(response.status).toBe(200)
              expect(await response.json()).toMatchObject({ route: `app${id}` })
            }
          }
          for (const [matched, path, expected] of [
            [
              '/catch/static',
              '/adapter-base/catch/static',
              { route: 'app/catch/static' },
            ],
            [
              '/catch/[id]',
              '/adapter-base/catch/one',
              { route: 'app/catch/[id]', id: 'one' },
            ],
            // The routing decision wins over the pathname.
            [
              '/catch/[id]',
              '/adapter-base/catch/%73tatic',
              { route: 'app/catch/[id]', id: 'static' },
            ],
            // A rewrite can forward the original pathname, even if it names
            // a different Go handler, together with the resolved query.
            [
              '/adapter-static',
              '/adapter-base/native/original?via=rewrite',
              {
                route: 'app/adapter-static',
                path: '/adapter-base/native/original',
                requestURI: '/adapter-base/native/original?via=rewrite',
                query: 'via=rewrite',
              },
            ],
            // A static output doesn't decode the original pathname for params.
            [
              '/adapter-static',
              '/adapter-base/native/%FF?via=rewrite',
              {
                route: 'app/adapter-static',
                path: '/adapter-base/native/%FF',
                requestURI: '/adapter-base/native/%FF?via=rewrite',
                query: 'via=rewrite',
              },
            ],
            ['/catch/[...slug]', '/adapter-base/catch/one/two', ['one', 'two']],
            ['/', '/adapter-base', { route: 'app' }],
            ['/index', '/adapter-base', { route: 'app' }],
            [
              '/index/catch/static',
              '/adapter-base/catch/static',
              { route: 'app/catch/static' },
            ],
            ['/native/[id]', '/adapter-base/native/one', { id: 'one' }],
            // Non-ASCII characters and a literal % in the route ID, raw or
            // percent-encoded, as the Next.js server accepts both.
            [
              '/adapter-special/café a 100%',
              '/adapter-base/adapter-special/caf%C3%A9%20a%20100%25',
              { path: '/adapter-base/adapter-special/caf%C3%A9%20a%20100%25' },
            ],
            [
              '/adapter-special/caf%C3%A9%20a%20100%25',
              '/adapter-base/adapter-special/caf%C3%A9%20a%20100%25',
              { path: '/adapter-base/adapter-special/caf%C3%A9%20a%20100%25' },
            ],
            [
              '/catch/%5Bid%5D',
              '/adapter-base/catch/one',
              { route: 'app/catch/[id]', id: 'one' },
            ],
          ] as const) {
            const response = await invoke(path, matched)
            expect(response.status).toBeLessThan(300)
            const body = await response.json()
            if (Array.isArray(expected)) {
              expect(body).toEqual(expected)
            } else {
              expect(body).toMatchObject(expected)
            }
          }
          for (const [matched, path] of [
            // No header, or a combined repeated value, selects nothing; the
            // pathname never selects a handler.
            [undefined, '/adapter-base/catch/static'],
            [['/catch/static', '/catch/static'], '/adapter-base/catch/static'],
            // basePath is not part of x-matched-path.
            ['/adapter-base/catch/static', '/adapter-base/catch/static'],
            // An escaped slash is never decoded, ? and # end the value, and
            // the value is decoded at most once.
            ['/catch%2Fstatic', '/adapter-base/catch/static'],
            ['/catch/static?x=1', '/adapter-base/catch/static'],
            ['/catch/static#x', '/adapter-base/catch/static'],
            ['/catch/%255Bid%255D', '/adapter-base/catch/one'],
            ['/not-a-go-output', '/adapter-base/catch/static'],
          ] as const) {
            expect((await invoke(path, matched)).status).toBe(404)
          }
          // Bytes that are not UTF-8 select nothing.
          expect(
            (
              await fetchViaHTTP(
                `http://127.0.0.1:${port}`,
                '/adapter-base/adapter-special/caf%C3%A9%20a%20100%25',
                undefined,
                {
                  headers: {
                    'x-matched-path': '/adapter-special/caf\u00e9 a 100%',
                  },
                }
              )
            ).status
          ).toBe(404)
        }
      )

      // Model an adapter that requires authorization for the static output and
      // allows the dynamic output. Its routing decision must survive invocation,
      // including encoded spellings that Go decodes to the static pathname.
      async function invokeAuthorized(path: string) {
        const resolved = await resolveRoutes({
          url: new URL(path, 'https://example.com'),
          buildId: context.buildId,
          basePath: context.config.basePath,
          requestBody: new ReadableStream({
            start(controller) {
              controller.close()
            },
          }),
          headers: new Headers(),
          pathnames: goOutputs.map((output) => output.pathname),
          routes: context.routing,
          invokeMiddleware: async () => ({}),
        })
        const output = goOutputs.find(
          (candidate) => candidate.pathname === resolved.resolvedPathname
        )
        if (!output)
          throw new Error(`No Go output for ${resolved.resolvedPathname}`)
        if (output.id === '/catch/static') return { status: 403, body: null }
        expect(output.id).toBe('/catch/[id]')
        expect(resolved.invocationTarget?.pathname).toBe(path)
        return withStandaloneRoute(output, async (fetchOutput) => {
          const response = await fetchOutput(path, {
            headers: { 'x-matched-path': '/catch/static' },
          })
          return { status: response.status, body: await response.json() }
        })
      }
      expect(
        (await invokeAuthorized('/adapter-base/catch/static')).status
      ).toBe(403)
      for (const path of [
        '/adapter-base/catch/%73tatic',
        '/adapter-base/catch/st%61tic',
      ]) {
        const response = await invokeAuthorized(path)
        expect(response.status).toBe(200)
        expect(response.body).toMatchObject({
          route: 'app/catch/[id]',
          id: 'static',
        })
      }
      // A long catch-all path is parsed only for the selected handler, regardless
      // of how many other route packages are present in the executable.
      await withStandaloneRoute(
        goOutputs.find((output) => output.id === '/catch/[...slug]')!,
        async (fetchOutput) => {
          const segments = Array.from({ length: 1024 }, (_, index) =>
            String(index)
          )
          const response = await fetchOutput(
            `/adapter-base/catch/${segments.join('/')}`
          )
          expect(response.status).toBe(200)
          expect(await response.json()).toEqual(segments)
        }
      )
      await withStandaloneRoute(
        goOutputs.find(
          (output) => output.pathname === '/adapter-base/methods'
        )!,
        async (fetchOutput) => {
          await expectAutomaticMethods((method) =>
            fetchOutput('/adapter-base/methods', { method })
          )
        }
      )
      await withStandaloneRoute(
        goOutputs.find(
          (output) => output.pathname === '/adapter-base/explicit-methods'
        )!,
        async (fetchOutput) => {
          await expectExplicitMethods((method) =>
            fetchOutput('/adapter-base/explicit-methods', { method })
          )
        }
      )
      await withStandaloneRoute(
        goOutputs.find(
          (output) => output.pathname === '/adapter-base/catch/[...slug]'
        )!,
        async (fetchOutput) => {
          const response = await fetchOutput(
            '/adapter-base/catch/one/two%20three'
          )
          expect(response.status).toBe(200)
          expect(await response.json()).toEqual(['one', 'two three'])
        }
      )

      // Adapters forward the final rewritten URL, including its query and basePath.
      await withStandaloneRoute(nativeOutput, async (fetchOutput) => {
        const destination =
          '/adapter-base/native/a%2Fb?key=%2f&key=one+two&nxtPid=caller'
        const response = await fetchOutput(destination, {
          method: 'POST',
          body: 'rewritten body',
        })
        expect(response.status).toBe(201)
        expect(await response.json()).toMatchObject({
          id: 'a/b',
          path: '/adapter-base/native/a%2Fb',
          requestURI: destination,
          query: 'key=%2f&key=one+two&nxtPid=caller',
          body: 'rewritten body',
        })
        expect((await fetchOutput('/alias')).status).toBe(404)
      })
      await withStandaloneRoute(
        goOutputs.find(
          (output) => output.pathname === '/adapter-base/catch/[...slug]'
        )!,
        async (fetchOutput) => {
          const response = await fetchOutput(
            '/adapter-base/catch/one%2Ftwo/three%20four'
          )
          expect(response.status).toBe(200)
          expect(await response.json()).toEqual(['one/two', 'three four'])
          await expectParameterParity(
            '/adapter-base/catch/[...slug]',
            fetchOutput
          )
        }
      )
      await withStandaloneRoute(
        goOutputs.find(
          (output) =>
            output.pathname === '/adapter-base/adapter-optional/[[...slug]]'
        )!,
        async (fetchOutput) => {
          await expectParameterParity(
            '/adapter-base/adapter-optional/[[...slug]]',
            fetchOutput
          )
          for (const [path, params] of [
            ['/adapter-base/adapter-optional', null],
            [
              '/adapter-base/adapter-optional/one%2Ftwo/three%20four',
              ['one/two', 'three four'],
            ],
          ] as const) {
            const response = await fetchOutput(`${path}?key=%252f`)
            expect(response.status).toBe(200)
            expect(await response.json()).toMatchObject({
              params,
              path,
              requestURI: `${path}?key=%252f`,
              query: 'key=%252f',
            })
          }
        }
      )
      for (const [pathname, escapedPath] of [
        ['/adapter-base/adapter-static', '/adapter-base/adapter-static'],
        [
          '/adapter-base/adapter-special/café a 100%',
          '/adapter-base/adapter-special/caf%C3%A9%20a%20100%25',
        ],
      ]) {
        await withStandaloneRoute(
          goOutputs.find((output) => output.pathname === pathname)!,
          async (fetchOutput) => {
            const destination = `${escapedPath}?key=%2f&key=one+two`
            const response = await fetchOutput(destination)
            expect(response.status).toBe(200)
            expect(await response.json()).toMatchObject({
              path: escapedPath,
              requestURI: destination,
              query: 'key=%2f&key=one+two',
            })
          }
        )
      }
    }, 180_000)
  })
}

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
