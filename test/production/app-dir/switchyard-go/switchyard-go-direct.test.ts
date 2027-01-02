import { readdir } from 'fs/promises'
import { join } from 'path'
import { findPort, retry } from 'next-test-utils'
import { request, type IncomingHttpHeaders } from 'http'
import { gunzipSync, inflateSync } from 'zlib'
import { nextTestSetup, type NextInstance } from 'e2e-utils'
import { SWITCHYARD_ENV } from 'next/dist/server/switchyard/bootstrap/env'

/**
 * Sends a GET, or a POST when there is a body, and returns the status, headers
 * and decompressed body. A body in parts is sent chunked.
 */
function getFrom(
  port: number,
  target: string,
  headers: Record<string, string | string[]> = {},
  body?: string | string[],
  method = body === undefined ? 'GET' : 'POST'
): Promise<{
  status: number
  headers: IncomingHttpHeaders
  body: Buffer
}> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: target,
        headers,
        method,
        // Resume Node in finally if a request unexpectedly needs it.
        signal: AbortSignal.timeout(5000),
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('error', reject)
        res.on('end', () => {
          try {
            const raw = Buffer.concat(chunks)
            const encoding = res.headers['content-encoding']
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body:
                encoding === 'gzip'
                  ? gunzipSync(raw)
                  : encoding === 'deflate'
                    ? inflateSync(raw)
                    : raw,
            })
          } catch (error) {
            reject(error)
          }
        })
      }
    )
    req.on('error', reject)
    if (Array.isArray(body)) {
      for (const part of body) req.write(part)
      req.end()
    } else {
      req.end(body)
    }
  })
}

async function read(
  server: number,
  path: string,
  method: string,
  headers: Record<string, string>
) {
  const res = await getFrom(server, path, headers, undefined, method)
  // Compare end-to-end headers, including length and validators.
  for (const key of ['date', 'connection', 'keep-alive', 'transfer-encoding']) {
    delete res.headers[key]
  }
  return res
}

async function withPlainStart(
  next: NextInstance,
  compare: (port: number) => Promise<void>
) {
  const port = await findPort()
  const stop = new AbortController()
  const exit = next.runCommand(['start', '-p', String(port)], {
    env: { NODE_ENV: 'production', [SWITCHYARD_ENV]: '0' },
    signal: stop.signal,
  })
  try {
    await retry(async () => {
      await getFrom(port, '/')
    })
    await compare(port)
  } finally {
    stop.abort()
    await exit
  }
}

/** What the echo route says it received. */
async function receivedFrom(
  port: number,
  target: string,
  headers: Record<string, string | string[]> = {},
  body?: string | string[]
): Promise<{
  parentPid: number
  method: string
  requestURI: string
  contentLength: number
  body: string
  params: Record<string, string>
  header: Record<string, string[]>
}> {
  const res = await getFrom(port, target, headers, body)
  expect(res.status).toBe(200)
  return JSON.parse(res.body.toString())
}

// Only self-hosted next start uses Switchyard. Pausing its Node process
// after warming the workers proves direct requests do not need Node to run.
// route.go requires Turbopack, and this suite also needs a switchyard build.
// @force-gate turbopack
// @force-gate switchyardBinary
describe('switchyard-go direct path', () => {
  const { next, skipped } = nextTestSetup({
    files: __dirname,
    // Exercise build files without the test harness's deployment query check.
    disableAutoSkewProtection: true,
    skipDeployment: true,
    env: { [SWITCHYARD_ENV]: '1', DEBUG: 'other,next:switch*' },
  })
  if (skipped) return

  const get = (target: string, headers?: Record<string, string | string[]>) =>
    getFrom(Number(next.appPort), target, headers)
  const received = (
    target: string,
    headers?: Record<string, string | string[]>,
    body?: string | string[]
  ) => receivedFrom(Number(next.appPort), target, headers, body)

  it('reports the requested path and destination without query or header values', async () => {
    const readTrace = () =>
      next.cliOutput
        .split('\n')
        .filter((line) => line.includes('next:switchyard dispatch'))
        .join('\n')
    // Node prints "Ready" before it loads the app and sends the route table.
    // Requests until then have no route in their line.
    await retry(async () => {
      await get('/')
      expect(readTrace()).toContain('reason="exact Node route" path="/"')
    })
    expect(await received('/go/users/first')).toMatchObject({
      params: { id: 'first' },
      parentPid: expect.any(Number),
    })
    await received('/go/echo?key=privateValue', { cookie: 'id=privateCookie' })
    await received('/go/echo?key=a+b')
    await retry(() => {
      const trace = readTrace()
      expect(trace).toContain(
        'node route="/go/users/[id]/route" reason="worker not ready" path="/go/users/first"'
      )
      expect(trace).toContain(
        'worker route="/go/echo/route" reason="worker answered" path="/go/echo"'
      )
      expect(trace).toContain(
        'node route="" reason="query characters" path="/go/echo"'
      )
      expect(trace).not.toMatch(/privateValue|privateCookie/)
    })
  })

  it('compares direct answers with plain start on the same build', async () => {
    const id = (await next.readFile('.next/BUILD_ID')).trim()
    const manifest = `/_next/static/${id}/_buildManifest.js`
    const chunks = await readdir(join(next.testDir, '.next/static/chunks'))
    const script = chunks.find((name) =>
      /^[a-zA-Z0-9_~-][a-zA-Z0-9._~-]*\.js$/.test(name)
    )
    if (!script) throw new Error('Missing build script')
    const chunk = '/_next/static/chunks/' + script
    await withPlainStart(next, async (port) => {
      const { parentPid } = await received('/go/echo')
      // A comparison of two Node responses would miss a dispatch regression.
      process.kill(parentPid, 'SIGSTOP')
      try {
        for (const path of [manifest + '?dpl=example', chunk]) {
          for (const method of ['GET', 'HEAD']) {
            const headers = { 'accept-encoding': 'identity' }
            const plain = await read(port, path, method, headers)
            expect(plain.status).toBe(200)
            expect(
              await read(Number(next.appPort), path, method, headers)
            ).toEqual(plain)
          }
        }
      } finally {
        process.kill(parentPid, 'SIGCONT')
      }
      await retry(() => {
        expect(next.cliOutput).toContain(
          `switchyard route="" reason="file" path="${manifest}"`
        )
      })
    })
  })

  it('serves a first catch-all request and warm routes while Node is paused', async () => {
    // The production build puts these routes in one executable.
    const { parentPid } = await received('/go/users/warm-up')
    process.kill(parentPid, 'SIGSTOP')
    try {
      for (const target of [
        '/go/users/42?sort=asc',
        '/go/echo',
        // A query already in the form Node writes reaches the worker as sent.
        '/go/echo?q=hello%20world&tags=a%2Cb',
        '/go/files/a/b.txt',
      ]) {
        expect((await received(target)).requestURI).toBe(target)
      }
      expect(await received('/go/echo', {}, 'hello')).toMatchObject({
        method: 'POST',
        body: 'hello',
        contentLength: 5,
      })
      // Of unknown length, and larger than any buffer on the way.
      const parts = Array.from({ length: 64 }, () => 'x'.repeat(16 * 1024))
      const chunked = await received('/go/echo', {}, parts)
      expect(chunked.contentLength).toBe(-1)
      expect(chunked.body.length).toBe(1024 * 1024)
      // As a browser or fetch sends it.
      const browser = { 'Accept-Encoding': 'gzip, deflate, br, zstd' }
      expect((await received('/go/echo', browser)).requestURI).toBe('/go/echo')
      const cases: Array<[string, string | undefined]> = [
        ['gzip, deflate, br, zstd', 'gzip'],
        // gzhttp only sends gzip (switchyard/httpserver/compress.go).
        ['deflate', undefined],
        ['br', undefined],
      ]
      for (const [accept, encoding] of cases) {
        const res = await get('/go/compress?size=2048', {
          'Accept-Encoding': accept,
        })
        expect(res.headers['content-encoding']).toBe(encoding)
        expect(res.headers['vary']).toBe('Accept-Encoding')
        expect(res.body.toString()).toBe('x'.repeat(2048))
      }
    } finally {
      process.kill(parentPid, 'SIGCONT')
    }
  })

  it('finishes a direct stream on SIGTERM and leaves no worker', async () => {
    const port = await findPort()
    const controller = new AbortController()
    const exit = next.runCommand(['start', '-p', String(port)], {
      signal: controller.signal,
      env: { NODE_ENV: 'production' },
    })
    try {
      let pid = 0
      await retry(async () => {
        pid = (await receivedFrom(port, '/go/echo')).parentPid
        expect(pid).toBeGreaterThan(1)
      })
      const warm = await getFrom(port, '/go/compress?size=1')
      const worker = Number(warm.headers['x-worker-pid'])
      expect(worker).toBeGreaterThan(1)

      // Pause Node to prove the stream went directly to the worker. With
      // the client waiting at the headers the body won't fit in the socket.
      process.kill(pid, 'SIGSTOP')
      let response: Response
      try {
        response = await fetch(
          `http://127.0.0.1:${port}/go/compress?size=65536&parts=256`,
          {
            headers: { 'Accept-Encoding': 'identity' },
            signal: AbortSignal.timeout(10000),
          }
        )
        expect(response.headers.get('x-worker-pid')).toBe(String(worker))
        process.kill(pid, 'SIGTERM')
      } finally {
        process.kill(pid, 'SIGCONT')
      }
      expect((await response.arrayBuffer()).byteLength).toBe(65536 * 256)
      expect((await exit).exitCode).toBe(143)
      await retry(() => {
        expect(() => process.kill(worker, 0)).toThrow(/ESRCH/)
      })
    } finally {
      controller.abort()
    }
  })

  it('keeps Node’s URL, header and compression handling', async () => {
    expect((await received('/go/users/a%20b')).params.id).toBe('a b')
    expect((await received('/go/echo?a')).requestURI).toBe('/go/echo?a=')
    const repeated = await received('/go/echo', {
      'User-Agent': ['first', 'second'],
    })
    expect(repeated.header['User-Agent']).toEqual(['first'])
    const compressed = await next.fetch('/go/extras', {
      headers: { 'Accept-Encoding': 'gzip' },
    })
    expect(compressed.status).toBe(200)
    expect(compressed.headers.get('content-encoding')).toBe('gzip')
  })
})

// The same app with a basePath: Node's route table carries it, and a direct
// request reaches the worker with the basePath in its URL, as through Node.
// @force-gate turbopack
// @force-gate switchyardBinary
describe('switchyard-go direct path with a basePath', () => {
  const { next, skipped } = nextTestSetup({
    files: __dirname,
    overrideFiles: {
      'next.config.ts': `
        import type { NextConfig } from 'next'
        const nextConfig: NextConfig = {
          basePath: '/docs',
          experimental: { goRoutes: true },
        }
        export default nextConfig
      `,
    },
    skipDeployment: true,
    env: { [SWITCHYARD_ENV]: '1' },
  })
  if (skipped) return

  const get = (target: string) => getFrom(Number(next.appPort), target)
  const received = (target: string) =>
    receivedFrom(Number(next.appPort), target)

  it('sends requests under the basePath directly while Node is paused', async () => {
    const { parentPid } = await received('/docs/go/echo')
    process.kill(parentPid, 'SIGSTOP')
    try {
      expect(await received('/docs/go/users/42?sort=asc')).toMatchObject({
        requestURI: '/docs/go/users/42?sort=asc',
        params: { id: '42' },
      })
      expect((await received('/docs/go/echo')).requestURI).toBe('/docs/go/echo')
    } finally {
      process.kill(parentPid, 'SIGCONT')
    }
  })

  it('leaves paths outside the basePath to Node', async () => {
    await received('/docs/go/echo')
    // The echo worker would answer a path without the basePath with a
    // plain-text 404; Node answers with its HTML 404 page.
    const res = await get('/go/echo')
    expect(res.status).toBe(404)
    expect(res.headers['content-type']).toMatch(/^text\/html/)
  })

  it('serves a public file that shadows the dynamic route', async () => {
    await received('/docs/go/echo')
    // Node's exact paths are kept without the basePath; Switchyard removes
    // it before matching, so the file still wins over /go/users/[id].
    const res = await get('/docs/go/users/from-public.txt')
    expect(res.status).toBe(200)
    expect(res.body.toString()).toBe('from public\n')
  })
})

// @force-gate turbopack
// @force-gate switchyardBinary
describe('switchyard-go with only a Proxy', () => {
  const { next, skipped } = nextTestSetup({
    files: __dirname,
    overrideFiles: {
      'proxy.ts': `
        import { NextResponse } from 'next/server'
        export function proxy() {
          const response = NextResponse.next()
          response.headers.set('x-proxy-ran', 'yes')
          return response
        }
      `,
    },
    skipDeployment: true,
    env: { [SWITCHYARD_ENV]: '1' },
  })
  if (skipped) return

  it('still runs Proxy once the route.go worker is ready', async () => {
    for (const id of ['cold', 'warm']) {
      const res = await getFrom(Number(next.appPort), '/go/users/' + id)
      expect(res.status).toBe(200)
      expect(JSON.parse(res.body.toString()).params.id).toBe(id)
      expect(res.headers['x-proxy-ran']).toBe('yes')
    }
  })
})
