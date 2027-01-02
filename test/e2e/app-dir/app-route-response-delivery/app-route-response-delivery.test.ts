import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import http from 'node:http'
import { promisify } from 'node:util'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

const execFileAsync = promisify(execFile)

function rawHttpGet(
  baseUrl: string,
  rawPath: string
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(baseUrl)
    const req = http.request(
      {
        host: parsed.hostname,
        port: Number(parsed.port),
        path: rawPath,
        method: 'GET',
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () =>
          resolve({
            status: res.statusCode || 0,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        )
      }
    )
    req.on('error', reject)
    req.end()
  })
}

describe('app-route-response-delivery', () => {
  const { next, isNextDeploy, isNextDev } = nextTestSetup({
    files: __dirname,
  })

  it('delivers buffered NextResponse.json with expected status, headers, and HEAD handling', async () => {
    const getRes = await next.fetch('/api/buffered-json')
    expect(getRes.status).toBe(201)
    expect(getRes.headers.get('content-type')).toContain('application/json')
    expect(getRes.headers.get('x-custom')).toBe('buffered')
    expect(await getRes.json()).toEqual({ ok: true, count: 42 })

    const headRes = await next.fetch('/api/buffered-json', { method: 'HEAD' })
    expect(headRes.status).toBe(201)
    expect(headRes.headers.get('content-type')).toContain('application/json')
    expect(await headRes.text()).toBe('')
  })

  it('preserves inherited status, statusText, and headers when NextResponse.json receives a Response as init', async () => {
    const res = await next.fetch('/api/json-from-response')
    expect(res.status).toBe(422)
    // The deployment proxy can replace the HTTP/1.1 reason phrase.
    if (!isNextDeploy) {
      expect(res.statusText).toBe('Unprocessable Entity')
    }
    expect(res.headers.get('x-upstream')).toBe('preserved')
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(await res.json()).toEqual({ error: 'invalid_payload' })
  })

  it('emits Set-Cookie from lazy NextResponse.cookies without leaking x-middleware-set-cookie', async () => {
    const res = await next.fetch('/api/buffered-cookies')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ withCookies: true })
    expect(res.headers.get('x-middleware-set-cookie')).toBeNull()
    const cookies = res.headers.getSetCookie()
    expect(cookies.some((c) => c.startsWith('session=abc123'))).toBe(true)
    expect(cookies.some((c) => c.startsWith('theme=dark'))).toBe(true)
  })

  it('delivers the body when response.body was accessed before returning NextResponse.json', async () => {
    const res = await next.fetch('/api/body-accessed')
    expect(res.status).toBe(200)
    expect(res.headers.get('x-had-stream')).toBe('true')
    expect(await res.json()).toEqual({ fallback: 'streamed' })
  })

  it('sends the public body of a subclass and supports frozen responses', async () => {
    const override = await next.fetch('/api/body-accessed?mode=override')
    expect(override.status).toBe(200)
    expect(await override.text()).toBe('formatted')
    const frozen = await next.fetch('/api/body-accessed?mode=frozen')
    expect(frozen.status).toBe(200)
    expect(await frozen.text()).toBe('bytes')
  })

  it('reads a JSON status getter only once', async () => {
    const res = await next.fetch('/api/json-from-response?getter=1')
    expect(res.status).toBe(422)
    expect(await res.json()).toEqual({ error: 'invalid_payload' })
  })

  it('streams multi-chunk ReadableStream responses with Set-Cookie headers', async () => {
    const res = await next.fetch('/api/stream')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/plain')
    expect(await res.text()).toBe('chunk-1:chunk-2')
    const cookies = res.headers.getSetCookie()
    expect(cookies.some((c) => c.startsWith('stream_a=1'))).toBe(true)
    expect(cookies.some((c) => c.startsWith('stream_b=2'))).toBe(true)
  })

  it('frames empty ReadableStream responses with Content-Length: 0 and does not commit 200 OK when a stream is locked or fails before chunk 1', async () => {
    // Hit twice so both cold and warm untraced App Route paths are exercised.
    for (let i = 0; i < 2; i++) {
      const emptyRes = await next.fetch('/api/stream?mode=empty')
      expect(emptyRes.status).toBe(200)
      expect(await emptyRes.text()).toBe('')

      const lockedRes = await next.fetch('/api/stream?mode=locked')
      expect(lockedRes.status).toBe(500)

      if (!isNextDeploy) {
        await expect(
          next.fetch('/api/stream?mode=first-chunk-error')
        ).rejects.toThrow()
      }
    }

    // Direct compiled route invocation without compression or preset Node
    // headers exercises sendResponseSyncOrAsync's fast streaming path
    // end-to-end through the real generated App Route handler.
    if (isNextDev || isNextDeploy) {
      return
    }

    const script = `
      const http = require('node:http')
      require('next/dist/build/adapter/setup-node-env.external')
      const mod = require('./.next/server/app/api/stream/route.js')
      async function main() {
        const server = http.createServer((req, res) => {
          Promise.resolve(mod.handler(req, res, {})).catch((err) => {
            if (!res.writableEnded) {
              res.statusCode = 500
              res.end(String(err))
            }
          })
        })
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
        const { port } = server.address()
        const request = (urlPath) =>
          new Promise((resolve) => {
            const req = http.request(
              { host: '127.0.0.1', port, path: urlPath, method: 'GET' },
              (response) => {
                const chunks = []
                response.on('data', (c) => chunks.push(c))
                response.on('end', () =>
                  resolve({
                    ok: true,
                    status: response.statusCode || 0,
                    contentLength: response.headers['content-length'] ?? null,
                    transferEncoding: response.headers['transfer-encoding'] ?? null,
                    body: Buffer.concat(chunks).toString('utf8'),
                  })
                )
              }
            )
            req.on('error', (err) =>
              resolve({ ok: false, code: err.code || err.message })
            )
            req.end()
          })
        try {
          // Warm up the route module first, then exercise the warm fast path.
          await request('/api/stream?mode=empty')
          const empty = await request('/api/stream?mode=empty')
          const locked = await request('/api/stream?mode=locked')
          const firstChunkError = await request('/api/stream?mode=first-chunk-error')
          process.stdout.write(JSON.stringify({ empty, locked, firstChunkError }))
        } finally {
          await new Promise((resolve) => server.close(resolve))
        }
      }
      main().catch((err) => {
        console.error(err)
        process.exit(1)
      })
    `
    const { stdout } = await execFileAsync(process.execPath, ['-e', script], {
      cwd: next.testDir,
      env: {
        ...process.env,
        NODE_ENV: 'production',
      },
    })
    const direct = JSON.parse(stdout) as {
      empty: {
        ok: boolean
        status: number
        contentLength: string | null
        transferEncoding: string | null
        body: string
      }
      locked: { ok: boolean; status: number }
      firstChunkError: { ok: boolean; status?: number; code?: string }
    }
    expect(direct.empty).toEqual({
      ok: true,
      status: 200,
      contentLength: '0',
      transferEncoding: null,
      body: '',
    })
    expect(direct.locked.ok).toBe(true)
    expect(direct.locked.status).toBe(500)
    expect(direct.firstChunkError.ok).toBe(false)
  })

  it('preserves req.url when req.nextUrl and req.headers are mutated on lazy NextRequest', async () => {
    const res = await next.fetch('/api/lazy-next-url?foo=bar')
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.originalPathname).toBe('/api/lazy-next-url')
    expect(data.originalSearch).toBe('?foo=bar')
    expect(data.mutatedPathname).toBe('/mutated-path')
    expect(new URL(data.url).pathname).toBe('/api/lazy-next-url')
    expect(new URL(data.url).search).toBe('?foo=bar')
  })

  it('supports Headers.prototype calls and preserves forEach parent identity on lazy NextRequest headers', async () => {
    const res = await next.fetch('/api/lazy-next-url?mode=headers-proto', {
      headers: {
        'x-proto-in': 'from-client',
        'x-proto-drop': 'remove-me',
      },
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      protoGet: 'from-client',
      protoHas: true,
      mutated: 'first, second',
      dropped: false,
      protoForEachValue: 'first, second',
      protoForEachMatchesParent: true,
      directForEachMatchesParent: true,
      entriesHasMut: true,
      iteratorHasMut: true,
    })
  })

  it('delivers gzip-compressed buffered NextResponse.json with pending revalidation', async () => {
    const res = await next.fetch('/api/revalidation-buffered', {
      headers: { 'accept-encoding': 'gzip' },
    })
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.revalidated).toBe(true)
    expect(data.padding).toBe('x'.repeat(2048))
  })

  it('delivers retained headers and cookies mutations made after NextResponse.clone()', async () => {
    const res = await next.fetch('/api/cloned-headers')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ retained: true })
    expect(res.headers.get('x-after-clone')).toBe('live')
    expect(res.headers.get('x-clone-had-after')).toBe('null')
    expect(res.headers.get('x-clone-cookie-count')).toBe('1')
    const cookies = res.headers.getSetCookie()
    expect(cookies.some((c) => c.startsWith('before_clone=1'))).toBe(true)
    expect(cookies.some((c) => c.startsWith('after_clone=2'))).toBe(true)
  })

  it('delivers iterable plain-object HeadersInit and supports Response.prototype calls on fast NextResponse', async () => {
    const webTextRes = await next.fetch('/api/iterable-headers?kind=response')
    expect(webTextRes.status).toBe(200)
    expect(webTextRes.headers.get('x-iterable')).toBe('from-response')
    expect(await webTextRes.text()).toBe('from-response')

    const webJsonRes = await next.fetch(
      '/api/iterable-headers?kind=response-json'
    )
    expect(webJsonRes.status).toBe(200)
    expect(webJsonRes.headers.get('x-iterable')).toBe('from-response-json')
    expect(await webJsonRes.json()).toEqual({ kind: 'response-json' })

    const nextTextRes = await next.fetch('/api/iterable-headers?kind=next')
    expect(nextTextRes.status).toBe(200)
    expect(nextTextRes.headers.get('x-iterable')).toBe('from-next')
    expect(await nextTextRes.text()).toBe('from-next')

    const nextJsonRes = await next.fetch('/api/iterable-headers?kind=next-json')
    expect(nextJsonRes.status).toBe(200)
    expect(nextJsonRes.headers.get('x-iterable')).toBe('from-next-json')
    expect(await nextJsonRes.json()).toEqual({ kind: 'next-json' })

    const protoRes = await next.fetch('/api/iterable-headers?kind=proto')
    expect(protoRes.status).toBe(200)
    expect(await protoRes.json()).toEqual({
      status: 201,
      header: 'yes',
      sameHeaders: true,
      text: '{"ok":true}',
      clonedText: '{"ok":true}',
      bodyUsed: true,
      liveBlobType: 'text/csv',
    })
  })

  it('handles warm dynamic App Routes (including encoded params and dot segments) and cold TLA unstable_cache', async () => {
    const dynRes = await next.fetch('/api/dynamic/hello?q=1')
    expect(dynRes.status).toBe(200)
    expect(await dynRes.json()).toEqual({ slug: 'hello', query: '1' })

    const pctParamRes = await next.fetch('/api/dynamic/100%25?q=2')
    expect(pctParamRes.status).toBe(200)
    expect(await pctParamRes.json()).toEqual({ slug: '100%', query: '2' })

    // Send a raw dot-segment request path without client-side URL normalization
    // so the server actually exercises its dot-segment URL parsing path.
    if (!isNextDeploy) {
      const dotSegRes = await rawHttpGet(
        next.url,
        '/api/other/../dynamic/world?q=3'
      )
      expect(dotSegRes.status).toBe(200)
      expect(JSON.parse(dotSegRes.body)).toEqual({ slug: 'world', query: '3' })
    }

    const tlaCacheRes = await next.fetch('/api/tla-unstable-cache')
    expect(tlaCacheRes.status).toBe(200)
    expect(await tlaCacheRes.json()).toEqual({ cachedAtInit: true })
  })

  it('flushes detached revalidateTag calls before response close on 204 App Route responses', async () => {
    const key = randomUUID()
    const readCached = async () => {
      const res = await next.fetch(`/api/revalidation-204?read=1&key=${key}`)
      expect(res.status).toBe(200)
      return (await res.json()) as { value: string }
    }

    // Remote Data Cache writes run asynchronously via waitUntil in deploy mode,
    // so wait until the entry is observed as cached before revalidating it.
    let cachedValue = ''
    await retry(async () => {
      const first = await readCached()
      const second = await readCached()
      expect(second.value).toBe(first.value)
      cachedValue = first.value
    })

    // Trigger detached revalidateTag() after the 204 handler returns, before close.
    const reval204Res = await next.fetch(`/api/revalidation-204?key=${key}`)
    expect(reval204Res.status).toBe(204)
    expect(await reval204Res.text()).toBe('')

    await retry(async () => {
      const after = await readCached()
      expect(after.value).not.toBe(cachedValue)
    })
  })

  it('assimilates foreign-realm Promises and custom thenables returned by non-async App Route handlers', async () => {
    // Hit each variant twice so both cold and warm untraced fast paths are exercised.
    for (let i = 0; i < 2; i++) {
      const foreignRes = await next.fetch(
        '/api/non-native-promise?kind=foreign'
      )
      expect(foreignRes.status).toBe(201)
      expect(await foreignRes.json()).toEqual({ source: 'foreign-promise' })

      const thenableRes = await next.fetch(
        '/api/non-native-promise?kind=thenable'
      )
      expect(thenableRes.status).toBe(202)
      expect(await thenableRes.json()).toEqual({ source: 'custom-thenable' })

      const notFoundRes = await next.fetch(
        '/api/non-native-promise?kind=foreign-not-found'
      )
      expect(notFoundRes.status).toBe(404)
    }
  })

  it('resolves optional catch-all App Route params for root and nested segments', async () => {
    for (let i = 0; i < 2; i++) {
      const rootRes = await next.fetch('/api/optional')
      expect(rootRes.status).toBe(200)
      expect(await rootRes.json()).toEqual({ slug: null })

      const segRes = await next.fetch('/api/optional/a/b')
      expect(segRes.status).toBe(200)
      expect(await segRes.json()).toEqual({ slug: ['a', 'b'] })
    }
  })

  it('initializes the current request IncrementalCache before loading cold TLA userland on direct invocations', async () => {
    const publicRes = await next.fetch('/api/tla-unstable-cache-revalidate')
    expect(publicRes.status).toBe(200)
    expect(await publicRes.json()).toEqual({ source: 'default' })

    // NextNodeServer in `next start` attaches `requestMeta.incrementalCache`
    // before invoking compiled routes, whereas direct serverless/adapter
    // invocations call the compiled route handler without an upstream cache.
    // Exercise the real built route bundles directly in isolated child
    // processes to verify cold TLA `unstable_cache()` uses the current
    // request's cache even when another route already populated
    // `globalThis.__incrementalCache`.
    if (isNextDev || isNextDeploy) {
      return
    }

    const previewManifest = JSON.parse(
      await next.readFile('.next/prerender-manifest.json')
    ) as { preview: { previewModeId: string } }
    const previewModeId = previewManifest.preview.previewModeId
    const cacheKey = randomUUID()

    const runDirectInvocation = async (
      label: string,
      steps: Array<{
        routeFile: string
        path: string
        method?: string
        headers?: Record<string, string>
      }>
    ) => {
      const script = `
        const http = require('node:http')
        require('next/dist/build/adapter/setup-node-env.external')
        const steps = JSON.parse(process.env.NEXT_TEST_STEPS)
        async function main() {
          const results = []
          for (const step of steps) {
            const mod = require(step.routeFile)
            const server = http.createServer((req, res) => {
              Promise.resolve(mod.handler(req, res, {})).catch((err) => {
                if (!res.writableEnded) {
                  res.statusCode = 500
                  res.end(String(err))
                }
              })
            })
            await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
            const { port } = server.address()
            try {
              const res = await new Promise((resolve, reject) => {
                const req = http.request(
                  {
                    host: '127.0.0.1',
                    port,
                    path: step.path,
                    method: step.method || 'GET',
                    headers: step.headers || {},
                  },
                  (response) => {
                    const chunks = []
                    response.on('data', (c) => chunks.push(c))
                    response.on('end', () => {
                      const text = Buffer.concat(chunks).toString('utf8')
                      resolve({
                        status: response.statusCode || 0,
                        body: text ? JSON.parse(text) : null,
                      })
                    })
                  }
                )
                req.on('error', reject)
                req.end()
              })
              results.push(res)
            } finally {
              await new Promise((resolve) => server.close(resolve))
            }
          }
          process.stdout.write(JSON.stringify(results))
        }
        main().catch((err) => {
          console.error(err)
          process.exit(1)
        })
      `
      const { stdout } = await execFileAsync(process.execPath, ['-e', script], {
        cwd: next.testDir,
        env: {
          ...process.env,
          NODE_ENV: 'production',
          NEXT_TEST_TLA_CACHE_KEY: cacheKey,
          NEXT_TEST_TLA_CACHE_LABEL: label,
          NEXT_TEST_STEPS: JSON.stringify(steps),
        },
      })
      return JSON.parse(stdout) as Array<{
        status: number
        body: Record<string, unknown>
      }>
    }

    // 1. Seed a fresh persisted unstable_cache entry on disk.
    const seeded = await runDirectInvocation('persisted', [
      {
        routeFile:
          './.next/server/app/api/tla-unstable-cache-revalidate/route.js',
        path: '/api/tla-unstable-cache-revalidate',
      },
    ])
    expect(seeded).toEqual([{ status: 200, body: { source: 'persisted' } }])

    // 2. Warm globalThis.__incrementalCache with a non-revalidating request
    // (a 405 TRACE request also marks customCacheHandlersReady on the route
    // module before returning without loading userland), then hit the cold TLA
    // route with a valid on-demand revalidation header: it must recompute.
    const revalidated = await runDirectInvocation('recomputed', [
      {
        routeFile: './.next/server/app/api/buffered-json/route.js',
        path: '/api/buffered-json',
      },
      {
        routeFile:
          './.next/server/app/api/tla-unstable-cache-revalidate/route.js',
        path: '/api/tla-unstable-cache-revalidate',
        method: 'TRACE',
      },
      {
        routeFile:
          './.next/server/app/api/tla-unstable-cache-revalidate/route.js',
        path: '/api/tla-unstable-cache-revalidate',
        headers: { 'x-prerender-revalidate': previewModeId },
      },
    ])
    expect(revalidated[0].status).toBe(201)
    expect(revalidated[1].status).toBe(405)
    expect(revalidated[2]).toEqual({
      status: 200,
      body: { source: 'recomputed' },
    })

    // 3. Reverse direction: warm globalThis.__incrementalCache with an
    // on-demand revalidation request (without loading TLA userland), then hit
    // the cold TLA route with a normal request: it must read the persisted
    // entry instead of recomputing with the previous cache.
    const persistedHit = await runDirectInvocation('should-not-recompute', [
      {
        routeFile: './.next/server/app/api/buffered-json/route.js',
        path: '/api/buffered-json',
      },
      {
        routeFile:
          './.next/server/app/api/tla-unstable-cache-revalidate/route.js',
        path: '/api/tla-unstable-cache-revalidate',
        method: 'TRACE',
        headers: { 'x-prerender-revalidate': previewModeId },
      },
      {
        routeFile:
          './.next/server/app/api/tla-unstable-cache-revalidate/route.js',
        path: '/api/tla-unstable-cache-revalidate',
      },
    ])
    expect(persistedHit[0].status).toBe(201)
    expect(persistedHit[1].status).toBe(405)
    expect(persistedHit[2]).toEqual({
      status: 200,
      body: { source: 'recomputed' },
    })
  })

  it('settles detached-socket 204 upgrades and waits for finish on pipelined HTTP/1.1 requests through built App Routes', async () => {
    const plain204 = await next.fetch('/api/detached-204')
    expect(plain204.status).toBe(204)

    if (isNextDev || isNextDeploy) {
      return
    }

    const script = `
      const http = require('node:http')
      const net = require('node:net')
      require('next/dist/build/adapter/setup-node-env.external')
      const detachedRoute = require('./.next/server/app/api/detached-204/route.js')
      const bufferedRoute = require('./.next/server/app/api/buffered-json/route.js')
      const streamRoute = require('./.next/server/app/api/stream/route.js')

      async function testDetached204() {
        // Warm instrumentation + route module first so the upgrade hits the warm fast path.
        const warmServer = http.createServer((req, res) => {
          detachedRoute.handler(req, res, { waitUntil() {}, requestMeta: { minimalMode: true, relativeProjectDir: '.' } })
        })
        await new Promise((r) => warmServer.listen(0, '127.0.0.1', r))
        await fetch('http://127.0.0.1:' + warmServer.address().port + '/api/detached-204')
        warmServer.closeAllConnections()
        await new Promise((r) => warmServer.close(r))

        return await new Promise((resolve, reject) => {
          const server = http.createServer()
          server.on('upgrade', (req, socket) => {
            const res = new http.ServerResponse(req)
            res.assignSocket(socket)
            globalThis.__takeSocket = () => {
              res.detachSocket(socket)
              socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n\\r\\n')
            }
            const timer = setTimeout(() => {
              socket.destroy()
              server.close(() => reject(new Error('built detached-204 route hung')))
            }, 3000)
            Promise.resolve(
              detachedRoute.handler(req, res, {
                waitUntil() {},
                requestMeta: { minimalMode: true, relativeProjectDir: '.' },
              })
            ).then(
              () => {
                clearTimeout(timer)
                globalThis.__takeSocket = undefined
                socket.destroy()
                server.close(() => resolve('settled'))
              },
              (err) => {
                clearTimeout(timer)
                globalThis.__takeSocket = undefined
                socket.destroy()
                server.close(() => reject(err))
              }
            )
          })
          server.listen(0, '127.0.0.1', () => {
            const req = http.get({
              hostname: '127.0.0.1',
              port: server.address().port,
              path: '/api/detached-204',
              headers: { connection: 'Upgrade', upgrade: 'websocket' },
            })
            req.on('upgrade', (_r, s) => s.destroy())
            req.on('error', () => {})
          })
        })
      }

      async function testPipelined(routeMod, secondPath) {
        let releaseFirst
        const firstGate = new Promise((r) => { releaseFirst = r })
        let firstEnded = false
        let secondSettledBeforeFirst = false
        let secondWritableFinished = false
        let resolveSecond
        const secondDone = new Promise((r) => { resolveSecond = r })

        const server = http.createServer(async (req, res) => {
          if (req.url === '/first') {
            await firstGate
            res.writeHead(200, { 'content-length': '5' })
            res.end('first')
            firstEnded = true
            return
          }
          const socketWasNull = res.socket === null
          await routeMod.handler(req, res, {
            waitUntil() {},
            requestMeta: { minimalMode: true, relativeProjectDir: '.' },
          })
          secondSettledBeforeFirst = !firstEnded
          secondWritableFinished = res.writableFinished
          resolveSecond({ socketWasNull, secondSettledBeforeFirst, secondWritableFinished })
        })

        await new Promise((r) => server.listen(0, '127.0.0.1', r))
        const { port } = server.address()
        try {
          await new Promise((resolve, reject) => {
            const client = net.connect(port, '127.0.0.1', () => {
              client.write(
                'GET /first HTTP/1.1\\r\\nHost: localhost\\r\\n\\r\\n' +
                'GET ' + secondPath + ' HTTP/1.1\\r\\nHost: localhost\\r\\nConnection: close\\r\\n\\r\\n'
              )
              setTimeout(releaseFirst, 60)
            })
            client.resume()
            client.on('end', resolve)
            client.on('error', reject)
          })
          return await secondDone
        } finally {
          server.closeAllConnections()
          await new Promise((r) => server.close(r))
        }
      }

      async function main() {
        const detached = await testDetached204()
        const pipelinedBuffered = await testPipelined(bufferedRoute, '/api/buffered-json')
        const pipelinedStream = await testPipelined(streamRoute, '/api/stream')
        process.stdout.write(JSON.stringify({ detached, pipelinedBuffered, pipelinedStream }))
      }
      main().catch((err) => {
        console.error(err)
        process.exit(1)
      })
    `

    const { stdout } = await execFileAsync(process.execPath, ['-e', script], {
      cwd: next.testDir,
      env: { ...process.env, NODE_ENV: 'production' },
    })
    const result = JSON.parse(stdout) as {
      detached: string
      pipelinedBuffered: {
        socketWasNull: boolean
        secondSettledBeforeFirst: boolean
        secondWritableFinished: boolean
      }
      pipelinedStream: {
        socketWasNull: boolean
        secondSettledBeforeFirst: boolean
        secondWritableFinished: boolean
      }
    }
    expect(result.detached).toBe('settled')
    expect(result.pipelinedBuffered).toEqual({
      socketWasNull: true,
      secondSettledBeforeFirst: false,
      secondWritableFinished: true,
    })
    expect(result.pipelinedStream).toEqual({
      socketWasNull: true,
      secondSettledBeforeFirst: false,
      secondWritableFinished: true,
    })
  })
})
