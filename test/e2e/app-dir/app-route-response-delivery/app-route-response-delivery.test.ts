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

  it('frames empty streams with Content-Length: 0 and returns 500 on pre-chunk-1 stream errors through App Routes', async () => {
    const emptyRes = await next.fetch('/api/stream?mode=empty')
    expect(emptyRes.status).toBe(200)
    expect(emptyRes.headers.get('content-type')).toContain('text/plain')
    expect(await emptyRes.text()).toBe('')

    const lockedRes = await next.fetch('/api/stream?mode=locked')
    expect(lockedRes.status).toBe(500)

    const readerErrorRes = await next.fetch('/api/stream?mode=reader-error')
    expect(readerErrorRes.status).toBe(500)

    if (isNextDeploy) {
      let rejected = false
      let status = 0
      try {
        const stringChunkRes = await next.fetch('/api/stream?mode=string-chunk')
        status = stringChunkRes.status
        await stringChunkRes.text()
      } catch {
        rejected = true
      }
      expect(rejected || status >= 500).toBe(true)
    } else {
      await expect(
        next.fetch('/api/stream?mode=string-chunk').then((res) => res.text())
      ).rejects.toThrow()
    }

    // Exercise the compiled App Route bundle directly without compression
    // middleware (which wraps res.end() on `next start`) so the uncompressed
    // ultra-fast streaming path in sendResponseSyncOrAsync is verified
    // end-to-end, including Content-Length: 0 framing and generated-handler 500s.
    if (isNextDev || isNextDeploy) {
      return
    }

    const script = `
      const http = require('node:http')
      require('next/dist/build/adapter/setup-node-env.external')
      const mod = require('./.next/server/app/api/stream/route.js')
      async function request(port, path) {
        return new Promise((resolve, reject) => {
          const req = http.request(
            { host: '127.0.0.1', port, path, method: 'GET' },
            (res) => {
              const chunks = []
              res.on('data', (c) => chunks.push(c))
              res.on('end', () =>
                resolve({
                  status: res.statusCode || 0,
                  contentLength: res.headers['content-length'] ?? null,
                  transferEncoding: res.headers['transfer-encoding'] ?? null,
                  body: Buffer.concat(chunks).toString('utf8'),
                })
              )
            }
          )
          req.on('error', reject)
          req.end()
        })
      }
      async function main() {
        const finishedOnResolve = {}
        const handlerRejected = {}
        const handlerPromises = []
        const server = http.createServer((req, res) => {
          const p = Promise.resolve(mod.handler(req, res, {})).then(
            () => {
              finishedOnResolve[req.url] = res.writableFinished
              handlerRejected[req.url] = false
            },
            () => {
              handlerRejected[req.url] = true
              if (!res.writableEnded) {
                res.statusCode = 599
                res.end('unexpected-handler-rejection')
              }
            }
          )
          handlerPromises.push(p)
        })
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
        const { port } = server.address()
        try {
          const empty = await request(port, '/api/stream?mode=empty')
          const locked = await request(port, '/api/stream?mode=locked')
          const readerError = await request(port, '/api/stream?mode=reader-error')
          let stringChunkRejected = false
          try {
            await request(port, '/api/stream?mode=string-chunk')
          } catch {
            stringChunkRejected = true
          }
          await Promise.all(handlerPromises)
          process.stdout.write(
            JSON.stringify({
              empty,
              locked,
              readerError,
              stringChunkRejected,
              finishedOnResolve,
              handlerRejected,
            })
          )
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
        status: number
        contentLength: string | null
        transferEncoding: string | null
        body: string
      }
      locked: { status: number }
      readerError: { status: number }
      stringChunkRejected: boolean
      finishedOnResolve: Record<string, boolean>
      handlerRejected: Record<string, boolean>
    }

    expect(direct.empty).toEqual({
      status: 200,
      contentLength: '0',
      transferEncoding: null,
      body: '',
    })
    expect(direct.finishedOnResolve['/api/stream?mode=empty']).toBe(true)
    expect(direct.handlerRejected['/api/stream?mode=empty']).toBe(false)
    expect(direct.locked.status).toBe(500)
    expect(direct.handlerRejected['/api/stream?mode=locked']).toBe(false)
    expect(direct.readerError.status).toBe(500)
    expect(direct.handlerRejected['/api/stream?mode=reader-error']).toBe(false)
    expect(direct.stringChunkRejected).toBe(true)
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

    const first = await readCached()
    const second = await readCached()
    expect(second.value).toBe(first.value)

    // Trigger detached revalidateTag() after the 204 handler returns, before close.
    const reval204Res = await next.fetch(`/api/revalidation-204?key=${key}`)
    expect(reval204Res.status).toBe(204)
    expect(await reval204Res.text()).toBe('')

    await retry(async () => {
      const after = await readCached()
      expect(after.value).not.toBe(first.value)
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
})
