import { nextTestSetup } from 'e2e-utils'
import {
  fetchViaHTTP,
  fetchViaRawHttp,
  findPort,
  getRedboxCallStack,
  getRedboxDescription,
  getRedboxHeader,
  getRedboxSource,
  initNextServerScript,
  killApp,
  retry,
  waitForNoRedbox,
  waitForRedbox,
} from 'next-test-utils'
import { request, type IncomingMessage } from 'http'
import { once } from 'events'
import { promises as fs } from 'fs'
import { dirname, join, relative } from 'path'
import { tmpdir } from 'os'
import { spawn } from 'child_process'
import { createHash } from 'crypto'
import stripAnsi from 'strip-ansi'
import type { AdapterOutput, NextAdapter } from 'next'
import { getRouteMatcher } from 'next/dist/shared/lib/router/utils/route-matcher'
import { getRouteRegex } from 'next/dist/shared/lib/router/utils/route-regex'
import { resolveRoutes } from '../../../../packages/next-routing/src'
import matchedPathCases from './matched-path-cases.json'

async function expectParameterParity(
  pattern: string,
  fetchPath: (path: string) => ReturnType<typeof fetchViaHTTP>
) {
  const reference = getRouteMatcher(getRouteRegex(pattern))
  const prefix = pattern.slice(0, pattern.indexOf('/['))
  const single = pattern.endsWith('/[id]')
  for (const encoded of [
    'a%2Fb',
    'a%252Fb',
    'caf%C3%A9',
    '%F0%9F%98%80',
    'one+two',
    '%255Bslug%255D',
    '_NEXTSEP_first',
    '_NEXTSEP__NEXTSEP_first',
  ]) {
    const path = `${prefix}/${encoded}${single ? '' : '/_NEXTSEP_tail%252Fend'}`
    const params = reference(path)
    if (params === false) throw new Error(`Reference did not match ${path}`)
    const response = await fetchPath(path)
    expect(response.status).toBe(single ? 201 : 200)
    const body = await response.json()
    if (single) {
      expect(body.id).toEqual(params.id)
      expect(body.privateMetadata).toBe(false)
    } else if (Array.isArray(body)) {
      expect(body).toEqual(params.slug)
    } else {
      expect(body.params).toEqual(params.slug)
      expect(body.value).toEqual((params.slug as string[]).join('/'))
    }
    if (!Array.isArray(body)) {
      expect(body.path).toBe(path)
      expect(body.requestURI).toBe(path)
    }
  }
  if (pattern.endsWith('/[[...slug]]')) {
    expect(reference(prefix)).toEqual({})
    const response = await fetchPath(prefix)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ params: null, value: '' })
  }
  for (const encoded of [
    '%FF',
    '%C0%AF',
    '%ED%A0%80',
    '%F0%80%80%80',
    '%invalid',
  ]) {
    const path = `${prefix}/${encoded}`
    expect(() => reference(path)).toThrow('failed to decode param')
    expect((await fetchPath(path)).status).toBe(400)
  }
}

async function expectAutomaticMethods(
  fetchMethod: (method: string) => ReturnType<typeof fetchViaHTTP>
) {
  for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
    const response = await fetchMethod(method)
    expect(response.status).toBe(200)
    expect(response.headers.get('x-handled-by')).toBe(method)
    expect(await response.text()).toBe(method)
  }
  const head = await fetchMethod('HEAD')
  expect(head.status).toBe(200)
  expect(head.headers.get('x-handled-by')).toBe('GET')
  expect(await head.text()).toBe('')
  const options = await fetchMethod('OPTIONS')
  expect(options.status).toBe(204)
  expect(options.headers.get('allow')).toBe(
    'DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT'
  )
  expect(await options.text()).toBe('')
}

async function expectExplicitMethods(
  fetchMethod: (method: string) => ReturnType<typeof fetchViaHTTP>
) {
  const get = await fetchMethod('GET')
  expect(get.status).toBe(200)
  expect(get.headers.get('x-handled-by')).toBe('GET')
  expect(await get.text()).toBe('GET')
  const head = await fetchMethod('HEAD')
  expect(head.status).toBe(202)
  expect(head.headers.get('x-handled-by')).toBe('HEAD')
  expect(await head.text()).toBe('')
  const options = await fetchMethod('OPTIONS')
  expect(options.status).toBe(202)
  expect(options.headers.get('x-handled-by')).toBe('OPTIONS')
  expect(options.headers.get('allow')).toBe('OPTIONS')
  expect(await options.text()).toBe('explicit OPTIONS')
  const missing = await fetchMethod('POST')
  expect(missing.status).toBe(405)
  expect(await missing.text()).toBe('')
}

// Vercel provisions Go only when the adapter is enabled.
// @force-gate turbopack && (!vercel || adapter)
describe('native-route-go', () => {
  const { next, isNextDev, isNextStart, isNextDeploy } = nextTestSetup({
    files: __dirname,
    env: {
      // Node's route-table watcher also needs polling in this fixture.
      WATCHPACK_POLLING: '50',
      TURBO_ENGINE_IGNORE_DIRTY: '1',
      TURBO_ENGINE_SNAPSHOT_IDLE_TIMEOUT_MILLIS: '1000',
      TURBO_ENGINE_SNAPSHOT_MIN_ACTIVE_TIME_MILLIS: '0',
    },
  })
  // A first native request waits for a cold Go build of the toolchain helper, the standard
  // library and the route. CI runs this suite three times concurrently with an empty Go build
  // cache, where that request has taken up to 168s, beyond the default 120s test timeout.
  const coldGoBuildTimeout = 180_000
  const route = 'app/(group)/native/[id]/route.go'
  const helper = 'app/(group)/native/[id]/helper.go'
  const nativePids = new Set<number>()
  const asset = 'app/(group)/native/[id]/assets/message.txt'
  const data = async (url = '/native/example') => {
    const response = await next.fetch(url)
    expect(response.status).toBe(201)
    const result = await response.json()
    nativePids.add(result.pid)
    return result
  }
  const lifecyclePid = () =>
    retry(async () => {
      const response = await next.fetch('/lifecycle')
      expect(response.status).toBe(200)
      const { pid } = await response.json()
      nativePids.add(pid)
      return pid as number
    }, 30_000)
  afterAll(async () => {
    if (isNextDeploy) return
    for (const pid of nativePids) {
      await retry(async () => {
        expect(() => process.kill(pid, 0)).toThrow()
      })
    }
  })
  // The hosted response does not yet merge the proxy's Vary header into Go's.
  // @force-gate !deploy
  it(
    'serves native methods, params, headers, cookies, query, and streamed request bodies',
    async () => {
      const response = await next.fetch('/native/a%20b?key=one&key=two', {
        method: 'POST',
        body: 'request body',
      })
      expect(response.status).toBe(201)
      expect(response.headers.get('x-handled-by')).toBe('POST')
      expect(response.headers.get('x-native-route')).toBe('yes')
      expect(response.headers.get('set-cookie')).toContain('first=1')
      expect(response.headers.get('set-cookie')).toContain('second=2')
      const vary = response.headers.get('vary')
      expect(vary).toContain('X-Go')
      expect(vary).not.toContain('X-Proxy')
      expect(response.headers.get('link')).toContain('</proxy.css>')
      expect(response.headers.get('link')).toContain('</go.css>')
      expect(await response.json()).toMatchObject({
        id: 'a b',
        method: 'POST',
        query: 'key=one&key=two',
        body: 'request body',
        sibling: 'sibling-v1',
        dependency: 'transitive-v1',
        embedded: 'embedded-v1',
        proxy: '1',
      })
      const get = await next.fetch('/native/get?omit-vary=1')
      expect(get.status).toBe(201)
      expect(get.headers.get('x-handled-by')).toBe('GET')
      expect(get.headers.get('vary')).toContain('X-Proxy')
      expect((await get.json()).method).toBe('GET')
      const head = await next.fetch('/native/head', { method: 'HEAD' })
      expect(head.status).toBe(201)
      expect(head.headers.get('x-handled-by')).toBe('GET')
      expect(await head.text()).toBe('')
      const options = await next.fetch('/native/options', { method: 'OPTIONS' })
      expect(options.status).toBe(204)
      expect(options.headers.get('allow')).toBe('GET, HEAD, OPTIONS, POST')
      // helper.go declares DELETE, but only route.go declares HTTP handlers.
      expect(
        (await next.fetch('/native/method', { method: 'DELETE' })).status
      ).toBe(405)
    },
    coldGoBuildTimeout
  )
  // @force-gate !deploy
  it(
    'finishes oversized proxied uploads when proxy copies the original Content-Length',
    async () => {
      // Compile the route first, so the abort timeout below only bounds the upload itself.
      await data('/native/upload')
      const response = await next.fetch('/native/upload', {
        method: 'POST',
        body: 'x'.repeat(128 * 1024),
        signal: AbortSignal.timeout(10_000),
      })
      expect(response.status).toBe(201)
      const result = await response.json()
      expect(result.body.length).toBeLessThanOrEqual(64 * 1024)
      expect(result.contentLength).toBe(result.body.length)
      expect(result.proxy).toBe('1')
    },
    coldGoBuildTimeout
  )
  it('dispatches every declared method and automatically implements HEAD and sorted OPTIONS', async () => {
    await expectAutomaticMethods((method) => next.fetch('/methods', { method }))
  })
  it('prefers explicit HEAD and OPTIONS handlers and rejects missing methods', async () => {
    await expectExplicitMethods((method) =>
      next.fetch('/explicit-methods', { method })
    )
  })
  it(
    'responds with 405 for TRACE on a Go route',
    async () => {
      // Fetch forbids TRACE, so send the request through Node's HTTP client.
      const response = await fetchViaRawHttp(next.url, '/explicit-methods', {
        method: 'TRACE',
      })
      expect(response.status).toBe(405)
    },
    coldGoBuildTimeout
  )
  // Rewrites to dynamic Go routes return 404 on Vercel adapter previews.
  // @gate !vercel
  it('uses Node routing, rewrites and proxy exactly once and coexists with JS and Pages', async () => {
    expect(await data('/rewritten/rewritten')).toMatchObject({
      id: 'rewritten',
      proxy: '1',
    })
    expect(await data('/proxy-target')).toMatchObject({
      id: 'proxy',
      proxy: '1',
    })
    expect(await (await next.fetch('/catch/one/two%20three')).json()).toEqual([
      'one',
      'two three',
    ])
    expect(await (await next.fetch('/js')).json()).toEqual({ language: 'js' })
    expect(await next.render('/legacy')).toContain('legacy page')
    expect(await next.render('/')).toContain('hello world')
  })
  // @force-gate !deploy
  it('reuses the process and ignores forged native metadata', async () => {
    const first = await data()
    expect((await data()).pid).toBe(first.pid)
    const response = await fetchViaRawHttp(next.url, '/native/trusted', {
      headers: {
        connection: 'x-next-internal-go-token',
        'x-next-internal-go-token': 'forged',
        'x-next-internal-test': 'internal value',
      },
    })
    expect(response.status).toBe(201)
    const result = await response.json()
    expect(result.id).toBe('trusted')
    expect(result.privateMetadata).toBe(false)
    for (const headers of [
      {},
      { 'x-next-internal-go-token': 'wrong' },
    ] as Record<string, string>[]) {
      const direct = await fetchViaHTTP(
        `http://${result.address}`,
        '/native/trusted',
        undefined,
        { headers }
      )
      expect(direct.status).toBe(403)
    }
  })
  it('matches Next parameter decoding and normalization', async () => {
    for (const pattern of [
      '/native/[id]',
      '/catch/[...slug]',
      '/adapter-optional/[[...slug]]',
    ]) {
      await expectParameterParity(pattern, (path) => next.fetch(path))
    }
  })
  // Rewrites to dynamic Go routes return 404 on Vercel adapter previews.
  // @gate !vercel
  it('passes the rewritten destination URL and derives parameters from it', async () => {
    for (const [source, destination, id] of [
      ['/alias', '/native/123', '123'],
      ['/rewritten/a%2Fb', '/native/a%2Fb', 'a/b'],
      ['/native/original', '/native/rewritten', 'rewritten'],
      ['/proxy-target', '/native/proxy', 'proxy'],
    ]) {
      expect(await data(`${source}?key=one&key=two`)).toMatchObject({
        id,
        path: destination,
        requestURI: `${destination}?key=one&key=two`,
        query: 'key=one&key=two',
      })
    }
    const catchAll = await next.fetch('/catch-alias/one%2Ftwo/three%20four')
    expect(catchAll.status).toBe(200)
    expect(await catchAll.json()).toEqual(['one/two', 'three four'])
    for (const [source, destination, params] of [
      ['/optional-alias', '/adapter-optional', null],
      [
        '/optional-alias/one%2Ftwo/three%20four',
        '/adapter-optional/one%2Ftwo/three%20four',
        ['one/two', 'three four'],
      ],
    ] as const) {
      const response = await next.fetch(`${source}?key=one&key=two`)
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        params,
        path: destination,
        requestURI: `${destination}?key=one&key=two`,
        query: 'key=one&key=two',
      })
    }
    const response = await next.fetch('/static-alias?key=one&key=two')
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      path: '/adapter-static',
      requestURI: '/adapter-static?key=one&key=two',
      query: 'key=one&key=two',
    })
  })
  // @force-gate !deploy
  it('includes basePath in rewritten Go destination URLs', async () => {
    const config = await next.readFile('next.config.ts')
    try {
      await next.stop()
      await next.patchFile(
        'next.config.ts',
        config.replace(
          'experimental:',
          "basePath: '/go-base',\n  experimental:"
        )
      )
      await next.start()
      expect(await data('/go-base/rewritten/a%2Fb?sort=asc')).toMatchObject({
        id: 'a/b',
        path: '/go-base/native/a%2Fb',
        requestURI: '/go-base/native/a%2Fb?sort=asc',
        query: 'sort=asc',
      })
      const response = await next.fetch(
        '/go-base/optional-alias/one%2Ftwo/three%20four?sort=asc'
      )
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        params: ['one/two', 'three four'],
        path: '/go-base/adapter-optional/one%2Ftwo/three%20four',
        requestURI: '/go-base/adapter-optional/one%2Ftwo/three%20four?sort=asc',
        query: 'sort=asc',
      })
    } finally {
      await next.stop()
      await next.patchFile('next.config.ts', config)
      await next.start()
    }
  })
  // @force-gate !deploy
  it('preserves repeated request headers and cancels streaming responses', async () => {
    await new Promise<void>((resolve, reject) => {
      const req = request(
        next.url + '/native/repeated',
        { headers: { 'x-repeated': ['one', 'two'], constructor: 'safe' } },
        (res) => {
          let body = ''
          res.on('data', (chunk) => {
            body += chunk
          })
          res.on('end', () => {
            try {
              expect(JSON.parse(body).repeated).toEqual(['one', 'two'])
              resolve()
            } catch (err) {
              reject(err)
            }
          })
        }
      )
      req.on('error', reject)
      req.end()
    })
    await new Promise<void>((resolve, reject) => {
      const req = request(next.url + '/native/stream?stream=1', (res) => {
        res.once('data', (chunk) => {
          expect(chunk.toString()).toBe('first')
          res.destroy()
          resolve()
        })
      })
      req.on('error', reject)
      req.end()
    })
    expect((await data()).id).toBe('example')
  })
  // @force-gate !deploy
  it('recovers after a native process crash', async () => {
    const first = await data()
    expect((await next.fetch('/native/crash?crash=1')).status).toBe(500)
    await retry(async () => {
      expect((await data()).pid).not.toBe(first.pid)
    })
  })
  if (isNextDev) {
    it('warns about mixed Go modules while continuing to serve in development', async () => {
      const outputStart = next.cliOutput.length
      await next.patchFile(
        'app/methods/go.mod',
        'module example.com/nested-methods\n\ngo 1.24\n',
        async () => {
          const response = await next.fetch('/methods')
          expect(response.status).toBe(200)
          expect(await response.text()).toBe('GET')
          await retry(() => {
            const output = stripAnsi(next.cliOutput.slice(outputStart))
            expect(output).toContain('route.go fails production builds')
            expect(output).toContain('must belong to one Go module')
            expect(output).toContain('app/methods/go.mod')
            expect(output).toContain('./go.mod')
            expect(output).toContain('./app/adapter-static/route.go')
          })
        }
      )
    })
    it('warns about adapter-incompatible IDs while serving them in development', async () => {
      const outputStart = next.cliOutput.length
      try {
        await next.patchFile(
          'app/index/dev-warning/route.go',
          `package route

import "net/http"

func GET(w http.ResponseWriter, r *http.Request) {
\tw.Write([]byte("dev warning route"))
}
`
        )
        const response = await next.fetch('/index/dev-warning')
        expect(response.status).toBe(200)
        expect(await response.text()).toBe('dev warning route')
        await retry(() => {
          const output = stripAnsi(next.cliOutput.slice(outputStart))
          expect(output).toContain(
            'route.go cannot be selected in adapter deployments'
          )
          expect(output).toContain('reads /index/dev-warning as /dev-warning')
          expect(output).toContain('Rename the folder')
        })
      } finally {
        await next.deleteFile('app/index')
      }
    })
    it.each(['delete', 'rename', 'replace'])(
      'retires the Go worker after route %s',
      async (change) => {
        const path = 'app/lifecycle/route.go'
        const source = await next.readFile(path)
        const pid = await lifecyclePid()
        const outputStart = next.cliOutput.length
        try {
          if (change === 'replace') {
            await next.patchFile(
              'app/lifecycle/route.ts',
              'export function GET() { return new Response("javascript") }'
            )
          }
          if (change === 'rename') {
            await next.renameFolder('app/lifecycle', 'app/lifecycle-renamed')
          } else {
            await next.deleteFile(path)
          }
          await retry(async () => {
            expect(() => process.kill(pid, 0)).toThrow()
          }, 30_000)
          if (change === 'replace') {
            await retry(async () => {
              expect(await next.render('/lifecycle')).toBe('javascript')
            }, 30_000)
          }
          // A Go endpoint whose route.go is gone must stop publishing output;
          // otherwise it races the replacement for the shared manifests.
          expect(next.cliOutput.slice(outputStart)).not.toContain(
            'conflicting effects for the same key'
          )
        } finally {
          if (change === 'rename') {
            await next.renameFolder('app/lifecycle-renamed', 'app/lifecycle')
          } else {
            if (change === 'replace')
              await next.deleteFile('app/lifecycle/route.ts')
            await next.patchFile(path, source)
          }
        }
      }
    )
    it('drains an active request when its Go route is removed', async () => {
      const path = 'app/lifecycle/route.go'
      const source = await next.readFile(path)
      const controller = new AbortController()
      const outputStart = next.cliOutput.length
      try {
        await lifecyclePid()
        const response = await next.fetch('/lifecycle?stream=1', {
          // Compression can buffer this deliberately unfinished JSON response.
          headers: { 'accept-encoding': 'identity' },
          signal: controller.signal,
        })
        const reader = response.body.getReader()
        let line = ''
        while (!line.includes('\n')) {
          const { value, done } = await reader.read()
          expect(done).toBe(false)
          line += new TextDecoder().decode(value)
        }
        const { pid } = JSON.parse(line)
        nativePids.add(pid)
        await next.deleteFile(path)
        await retry(async () => {
          expect((await next.fetch('/lifecycle')).status).toBe(404)
        }, 30_000)
        expect(() => process.kill(pid, 0)).not.toThrow()
        controller.abort()
        await reader.cancel().catch(() => {})
        await retry(async () => {
          expect(() => process.kill(pid, 0)).toThrow()
        }, 30_000)
        expect(next.cliOutput.slice(outputStart)).not.toContain(
          'conflicting effects for the same key'
        )
      } finally {
        controller.abort()
        await next.patchFile(path, source)
      }
    })
    // Creating symlinks may require elevated privileges on Windows.
    if (process.platform !== 'win32') {
      it('serves a Go route that becomes a symlink and recovers', async () => {
        const path = 'app/lifecycle/route.go'
        const target = 'internal/lifecycle-link/route.go'
        const source = await next.readFile(path)
        const pid = await lifecyclePid()
        const outputStart = next.cliOutput.length
        try {
          await next.patchFile(
            target,
            source.replace(
              'map[string]int{"pid": os.Getpid()}',
              'map[string]any{"linked": true, "pid": os.Getpid()}'
            )
          )
          await next.deleteFile(path)
          await fs.symlink(
            relative(
              dirname(join(next.testDir, path)),
              join(next.testDir, target)
            ),
            join(next.testDir, path)
          )
          // Route discovery resolves the link and builds the target's handler, while
          // the endpoint for the original path stops publishing output.
          await retry(async () => {
            const response = await next.fetch('/lifecycle')
            expect(response.status).toBe(200)
            const body = await response.json()
            nativePids.add(body.pid)
            expect(body).toEqual({ linked: true, pid: expect.any(Number) })
            expect(body.pid).not.toBe(pid)
          }, 30_000)
          expect(next.cliOutput.slice(outputStart)).not.toContain(
            'conflicting effects for the same key'
          )
        } finally {
          await next.deleteFile(path)
          await next.deleteFile('internal/lifecycle-link')
          await next.patchFile(path, source)
        }
        await retry(async () => {
          const response = await next.fetch('/lifecycle')
          expect(response.status).toBe(200)
          const body = await response.json()
          nativePids.add(body.pid)
          expect(body).toEqual({ pid: expect.any(Number) })
        }, 30_000)
      })
    }
    it('reports conflicting Go and TS handlers from Rust and recovers', async () => {
      const path = 'app/(group)/native/[id]/route.ts'
      const goPath = 'app/(group)/native/[id]/route.go'
      const goSource = await next.readFile(goPath)
      try {
        await next.patchFile(
          path,
          'export function GET() { return new Response("conflict") }'
        )
        // Recreate route.go so filesystems that list entries in creation order
        // list it after route.ts. The result must not depend on that order.
        await next.deleteFile(goPath)
        await next.patchFile(goPath, goSource)
        await retry(async () => {
          const response = await next.fetch('/native/example')
          expect(response.status).toBe(500)
          expect(await response.text()).toContain(
            'Conflicting App Router handlers'
          )
        }, 30_000)
      } finally {
        await next.deleteFile(path)
      }
      await retry(async () => {
        expect((await data()).id).toBe('example')
      }, 30_000)
    })
    it('reports the disabled Go experiment from Rust and recovers when enabled', async () => {
      const config = await next.readFile('next.config.ts')
      try {
        await next.stop()
        await next.patchFile(
          'next.config.ts',
          config.replace('goRoutes: true', 'goRoutes: false')
        )
        await next.start({ env: { TURBOPACK_GO: '/missing-go-toolchain' } })
        expect((await next.fetch('/native/disabled')).status).toBe(500)
        expect(next.cliOutput).toContain(
          'route.go requires experimental.goRoutes: true'
        )
      } finally {
        await next.stop()
        await next.patchFile('next.config.ts', config)
        await next.start()
      }
      expect((await data()).id).toBe('example')
    })
    it('repairs ordinary JS route errors alongside native routes', async () => {
      const source = await next.readFile('app/js/route.ts')
      try {
        await next.patchFile('app/js/route.ts', 'export function GET( {')
        expect((await next.fetch('/js')).status).toBe(500)
      } finally {
        await next.patchFile('app/js/route.ts', source)
      }
      await retry(async () => {
        const response = await next.fetch('/js')
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ language: 'js' })
      })
    })

    it.each(
      [
        ['ts', 'js'],
        ['js', 'ts'],
        ['ts', 'go', 'js'],
        ['js', 'go', 'ts'],
        ['go', 'js'],
      ].map((extensions) => ({ extensions, history: extensions.join('-') }))
    )(
      'serves the current handler throughout $history',
      async ({ extensions, history }) => {
        const pathname = `/switch-${history}`
        let file: string | undefined
        try {
          for (const extension of extensions) {
            if (file) {
              await next.deleteFile(file)
            }
            file = `app${pathname}/route.${extension}`
            const body = `handler-${extension}`
            await next.patchFile(
              file,
              extension === 'go'
                ? `package route
import "net/http"
func GET(w http.ResponseWriter, r *http.Request) { w.Write([]byte("${body}")) }
`
                : `export function GET() { return new Response('${body}') }`
            )
            await retry(async () => {
              const res = await next.fetch(pathname)
              expect(res.status).toBe(200)
              expect(await res.text()).toBe(body)
            }, 30_000)
            const res = await next.fetch(pathname)
            expect(res.status).toBe(200)
            expect(await res.text()).toBe(body)
          }
        } finally {
          await next.deleteFile(`app${pathname}`)
        }
      }
    )

    it('shows a Go panic with the request and user helper frames', async () => {
      const path = 'app/panic-diagnostic/route.go'
      const helper = 'app/panic-diagnostic/helper.go'
      try {
        await next.patchFile(
          helper,
          `package route
func panicInHelper() {
  panic("panic from a Go helper")
}
`
        )
        await next.patchFile(
          path,
          `package route
import "net/http"
func GET(w http.ResponseWriter, r *http.Request) {
  w.Header().Set("X-Before-Panic", "discard this")
  panicInHelper()
}
`
        )
        await retry(async () => {
          const response = await next.fetch('/panic-diagnostic')
          expect(response.status).toBe(500)
          expect(response.headers.has('x-before-panic')).toBe(false)
        }, 30_000)
        const browser = await next.browser('/panic-diagnostic')
        await waitForRedbox(browser)
        const description = await getRedboxDescription(browser)
        expect(description).toBe(
          'Go panic in GET /panic-diagnostic: panic from a Go helper'
        )
        const frames = await getRedboxCallStack(browser)
        expect(frames).toEqual([
          expect.stringContaining(`panicInHelper ${helper} (3:1)`),
          expect.stringContaining(`GET ${path} (5:1)`),
        ])
        await browser.close()
      } finally {
        await next.deleteFile('app/panic-diagnostic')
      }
    })

    it('preserves the response status when a flushed Go stream panics', async () => {
      const path = 'app/panic-stream/route.go'
      try {
        await next.patchFile(
          path,
          `package route
import "net/http"
func GET(w http.ResponseWriter, r *http.Request) {
  w.WriteHeader(http.StatusAccepted)
  w.Write([]byte("partial response"))
  w.(http.Flusher).Flush()
  panic("stream panic")
}
func POST(w http.ResponseWriter, r *http.Request) { w.Write([]byte("still running")) }
func PUT(w http.ResponseWriter, r *http.Request) { panic(http.ErrAbortHandler) }
`
        )
        await retry(async () => {
          const res = await next.fetch('/panic-stream', { method: 'POST' })
          expect(await res.text()).toBe('still running')
        }, 30_000)
        const outputStart = next.cliOutput.length
        const response = await new Promise<{
          status: number
          body: string
          complete: boolean
        }>((resolve, reject) => {
          request(next.url + '/panic-stream', (res) => {
            res.setEncoding('utf8')
            let body = ''
            res.on('data', (chunk) => (body += chunk))
            res.on('error', () => {})
            res.once('close', () => {
              resolve({ status: res.statusCode!, body, complete: res.complete })
            })
          })
            .on('error', reject)
            .end()
        })
        expect(response).toEqual({
          status: 202,
          body: 'partial response',
          complete: false,
        })
        await retry(async () => {
          const output = stripAnsi(next.cliOutput.slice(outputStart))
          expect(output).toContain('Go route response aborted after status 202')
          expect(output).toContain('GET /panic-stream 202')
          expect(output).toContain('stream panic')
          expect(output).not.toContain('GET /panic-stream 500')
        })
        const abortOutputStart = next.cliOutput.length
        expect(
          (await next.fetch('/panic-stream', { method: 'PUT' })).status
        ).toBe(500)
        expect(next.cliOutput.slice(abortOutputStart)).not.toMatch(
          /panicked while handling PUT|net\/http: abort Handler/
        )
        const subsequent = await next.fetch('/panic-stream', { method: 'POST' })
        expect(await subsequent.text()).toBe('still running')
      } finally {
        await next.deleteFile(path)
      }
    })

    it.each([
      [
        'func Get(w http.ResponseWriter, r *http.Request) {}',
        'Rename the `Get` function to `GET`.',
      ],
      [
        'var GET = func(w http.ResponseWriter, r *http.Request) {}',
        'Declare `GET` as a top-level function.',
      ],
      [
        'func Handler(w http.ResponseWriter, r *http.Request) {}',
        'Declare a top-level function named GET',
      ],
      [
        'func GET(w http.ResponseWriter, r *http.Request) {}',
        'Go excluded route.go for the current build constraints.',
      ],
    ])(
      'reports zero methods for %s and recovers',
      async (declaration, diagnostic) => {
        const path = 'app/no-methods/route.go'
        const prefix = diagnostic.startsWith('Go excluded')
          ? '//go:build ignore\n\n'
          : ''
        try {
          const outputStart = next.cliOutput.length
          await next.patchFile(
            path,
            `${prefix}package route
import "net/http"
${declaration}
`
          )
          await retry(async () => {
            expect((await next.fetch('/no-methods')).status).toBe(500)
            const output = stripAnsi(next.cliOutput.slice(outputStart))
            expect(output).toContain('route.go registers no HTTP methods')
            expect(output).toContain(diagnostic)
          }, 30_000)
          await next.patchFile(
            path,
            `package route
import "net/http"
func GET(w http.ResponseWriter, r *http.Request) { w.Write([]byte("recovered")) }
`
          )
          await retry(async () => {
            expect(await next.render('/no-methods')).toBe('recovered')
          })
        } finally {
          await next.deleteFile(path)
        }
      }
    )

    it('reports both Go declaration locations without temporary overlay paths', async () => {
      const path = 'app/duplicate-method/route.go'
      const outputStart = next.cliOutput.length
      try {
        await next.patchFile(
          path,
          `package route
import "net/http"
func GET(w http.ResponseWriter, r *http.Request) {}
func GET(w http.ResponseWriter, r *http.Request) {}
`
        )
        await retry(async () => {
          expect((await next.fetch('/duplicate-method')).status).toBe(500)
          const output = stripAnsi(next.cliOutput.slice(outputStart))
          expect(output).toContain(`${path}:4:6`)
          expect(output).toContain(`${path}:3:6: other declaration of GET`)
          expect(output).not.toContain('turbopack-go-overlay-')
          expect(output).not.toContain(`\t${path}`)
        }, 30_000)
      } finally {
        await next.deleteFile(path)
      }
    })

    it('rebuilds the dispatch table and Allow header when method declarations change', async () => {
      const path = 'app/methods/route.go'
      const source = await next.readFile(path)
      try {
        await next.patchFile(
          path,
          source.replace('func DELETE(', 'func deleted(')
        )
        await retry(async () => {
          expect(
            (await next.fetch('/methods', { method: 'DELETE' })).status
          ).toBe(405)
          const options = await next.fetch('/methods', { method: 'OPTIONS' })
          expect(options.status).toBe(204)
          expect(options.headers.get('allow')).toBe(
            'GET, HEAD, OPTIONS, PATCH, POST, PUT'
          )
        })
      } finally {
        await next.patchFile(path, source)
      }
      await retry(async () => {
        const response = await next.fetch('/methods', { method: 'DELETE' })
        expect(response.status).toBe(200)
        expect(await response.text()).toBe('DELETE')
        const options = await next.fetch('/methods', { method: 'OPTIONS' })
        expect(options.headers.get('allow')).toBe(
          'DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT'
        )
      })
    })
    it('rebuilds route, siblings, transitive imports and embeds, and repairs compiler errors', async () => {
      const initial = await data()
      await next.patchFile(helper, (s) => s.replace('sibling-v1', 'sibling-v2'))
      await retry(async () => {
        const current = await data()
        expect(current.sibling).toBe('sibling-v2')
        expect(current.pid).not.toBe(initial.pid)
      })
      await retry(async () => {
        expect(() => process.kill(initial.pid, 0)).toThrow()
      })
      await fs.writeFile(
        join(next.testDir, helper),
        (await next.readFile(helper)).replace('sibling-v2', 'sibling-immediate')
      )
      // No watcher-settling delay: the first request must ensure current inputs.
      expect((await data()).sibling).toBe('sibling-immediate')
      await next.patchFile('internal/deep/message.go', (s) =>
        s.replace('transitive-v1', 'transitive-v2')
      )
      await retry(async () => {
        expect((await data()).dependency).toBe('transitive-v2')
      })
      await next.patchFile(asset, 'embedded-v2')
      await retry(async () => {
        expect((await data()).embedded).toBe('embedded-v2')
      })
      await next.patchFile('app/(group)/native/[id]/assets/extra.txt', 'extra')
      await retry(async () => {
        expect((await data()).assetCount).toBe(2)
      })
      await next.deleteFile('app/(group)/native/[id]/assets/extra.txt')
      await retry(async () => {
        expect((await data()).assetCount).toBe(1)
      })
      const original = await next.readFile(route)
      await next.patchFile(
        route,
        original.replace('func GET', 'invalid syntax\nfunc GET')
      )
      await retry(async () => {
        expect((await next.fetch('/native/error')).status).toBe(500)
      })
      expect(next.cliOutput).toContain('route.go')
      await next.patchFile(route, original)
      await retry(async () => {
        expect((await data()).id).toBe('example')
      })
    })
    it('shows a Go syntax error at the source location and clears it after a fix', async () => {
      await data()
      const browser = await next.browser('/')
      const source = await next.readFile(route)
      const invalidLine = 'var brokenGoRoute = )'
      const lines = source.trimEnd().split('\n')
      const line = lines.length + 2
      const column = invalidLine.indexOf(')') + 1
      const outputStart = next.cliOutput.length

      await next.patchFile(
        route,
        `${lines.join('\n')}\n\n${invalidLine}\n`,
        async () => {
          expect(
            await browser.eval(
              async () => (await fetch('/native/error')).status
            )
          ).toBe(500)
          await waitForRedbox(browser)
          expect(await getRedboxHeader(browser)).toContain('Build Error')
          const frame = await getRedboxSource(browser)
          expect(frame).toContain(`${route} (${line}:${column})`)
          expect(frame).toContain('Go compiler error: syntax error')
          expect(frame).toContain(`> ${line} | ${invalidLine}`)
          expect(stripAnsi(next.cliOutput.slice(outputStart))).toContain(
            `${route}:${line}:${column}`
          )
        }
      )

      await retry(async () => {
        expect((await data()).id).toBe('example')
      })
      await waitForNoRedbox(browser)
    })
    it('rejects package main and recovers after the package is renamed', async () => {
      const path = 'app/package-main/route.go'
      const source =
        'package main\nimport "net/http"\nfunc GET(w http.ResponseWriter, r *http.Request) { w.Write([]byte("renamed")) }\n'
      const outputStart = next.cliOutput.length
      await next.patchFile(path, source)
      await retry(async () => {
        expect((await next.fetch('/package-main')).status).toBe(500)
        expect(next.cliOutput.slice(outputStart)).toContain(
          'route.go must not use `package main`'
        )
      }, 30_000)
      await next.patchFile(
        path,
        source.replace('package main', 'package route')
      )
      await retry(async () => {
        expect(await next.render('/package-main')).toBe('renamed')
      })
      await next.deleteFile(path)
    })
    it('repairs a first compilation failure and survives a persistent cache restart', async () => {
      const path = 'app/first-error/route.go'
      const source =
        'package route\nimport "net/http"\nfunc GET(w http.ResponseWriter, r *http.Request) { w.Write([]byte("first-repaired")) }\n'
      const outputStart = next.cliOutput.length
      await next.patchFile(path, source + '\ninvalid syntax\n')
      // A newly added route enters the polling route table asynchronously.
      await retry(async () => {
        expect((await next.fetch('/first-error')).status).toBe(500)
        const output = next.cliOutput.slice(outputStart)
        expect(output).toContain('app/first-error/route.go')
        expect(output).toContain('syntax error')
      }, 30_000)
      await next.patchFile(path, source)
      await retry(async () => {
        expect(await next.render('/first-error')).toBe('first-repaired')
      })
      const before = await data()
      await next.stop()
      try {
        const entries = await fs.readdir(
          join(next.testDir, next.distDir, 'cache', 'turbopack'),
          { recursive: true, withFileTypes: true }
        )
        let cacheSize = 0
        for (const entry of entries) {
          if (entry.isFile()) {
            cacheSize += (
              await fs.stat(join(entry.parentPath ?? entry.path, entry.name))
            ).size
          }
        }
        expect(cacheSize).toBeGreaterThan(0)
      } finally {
        await next.start()
      }
      expect((await data()).id).toBe('example')
      expect(await next.render('/first-error')).toBe('first-repaired')
      expect(() => process.kill(before.pid, 0)).toThrow()
      // Discovery must register watchers again after restoring persistent compiler output.
      await next.patchFile(
        path,
        source.replace('first-repaired', 'after-restart')
      )
      await retry(async () => {
        expect(await next.render('/first-error')).toBe('after-restart')
      })
      await next.patchFile(path, source + '\ninvalid syntax\n')
      await retry(async () => {
        expect((await next.fetch('/first-error')).status).toBe(500)
      })
      await next.patchFile(path, source)
      await retry(async () => {
        expect(await next.render('/first-error')).toBe('first-repaired')
      })
      await next.deleteFile(path)
    })
    it('caches startup errors and repairs them after an edit', async () => {
      const path = 'app/startup/route.go'
      const source = `package route
import (
  "fmt"
  "net/http"
)
func init() { fmt.Println("starting Go fixture"); panic("startup-fixture-error") }
func GET(w http.ResponseWriter, r *http.Request) { w.Write([]byte("recovered")) }
`
      try {
        await next.patchFile(path, source)
        await retry(async () => {
          expect((await next.fetch('/startup')).status).toBe(500)
        }, 30_000)
        const browser = await next.browser('/startup')
        await waitForRedbox(browser)
        const description = await getRedboxDescription(browser)
        expect(description).toContain('Native route exited before readiness')
        expect(description).toContain('panic: startup-fixture-error')
        expect(description).toContain(`${path}:6`)
        await browser.close()
        const attempts = () =>
          (next.cliOutput.match(/^starting Go fixture$/gm) || []).length
        expect(attempts()).toBe(1)
        expect((await next.fetch('/startup')).status).toBe(500)
        expect(attempts()).toBe(1)
        await next.patchFile(
          path,
          source.replace('  "fmt"\n', '').replace(/func init\(\).*\n/, '')
        )
        await retry(async () => {
          expect(await next.render('/startup')).toBe('recovered')
        })
      } finally {
        await next.deleteFile(path)
      }
    })
    it('discovers route additions, removals and renames', async () => {
      const source = await next.readFile('app/catch/[...slug]/route.go')
      await next.patchFile('app/added/route.go', source)
      // A request issued before discovery can compile the 404 page first.
      await retry(async () => {
        expect((await next.fetch('/added')).status).toBe(200)
      }, 30_000)
      await next.renameFolder('app/added', 'app/renamed')
      await retry(async () => {
        expect((await next.fetch('/added')).status).toBe(404)
        expect((await next.fetch('/renamed')).status).toBe(200)
      }, 30_000)
      await next.deleteFile('app/renamed/route.go')
      await retry(async () => {
        expect((await next.fetch('/renamed')).status).toBe(404)
      }, 30_000)
    })
  }
  if (isNextStart) {
    it('serves every Go route from one production worker', async () => {
      const manifest: Record<string, string> = JSON.parse(
        await next.readFile('.next/server/app-paths-manifest.json')
      )
      const executables = new Set<string>()
      for (const [page, entry] of Object.entries(manifest)) {
        if (!entry.endsWith('.native.json')) continue
        const descriptor = JSON.parse(
          await next.readFile('.next/server/' + entry)
        )
        executables.add(descriptor.executable)
        // The compiler records the route ID that selects this handler.
        if (page === '/(group)/native/[id]/route') {
          expect(descriptor.route).toBe('/native/[id]')
        }
        if (page === '/adapter-special/café a 100%/route') {
          expect(descriptor.route).toBe('/adapter-special/café a 100%')
        }
      }
      expect([...executables]).toEqual([expect.stringMatching(/^go-routes-/)])
      // Next.js names the routed handler; the shared process serves both.
      expect(await lifecyclePid()).toBe((await data()).pid)
    })

    // Next.js names the routed handler's ID in x-matched-path and replaces
    // every value the client sent, in any letter case, so a client cannot
    // choose another handler compiled into the shared executable.
    async function expectForgedRoutingIgnored() {
      const url = new URL(next.url)
      const forged = [
        'X-Matched-Path',
        '/adapter-static',
        'x-matched-path',
        '/catch/[...slug]',
        'X-MATCHED-PATH',
        '/native/[id]',
      ]
      const get = (path: string) =>
        new Promise<{ status: number; body: string }>((resolve, reject) => {
          const req = request(
            {
              host: url.hostname,
              port: url.port,
              path,
              // A raw header list keeps repeated fields and their letter case.
              // Node accepts it, though its types only list a header object.
              headers: ['Host', url.host, ...forged] as unknown as Record<
                string,
                string
              >,
            },
            (res) => {
              let body = ''
              res.setEncoding('utf8')
              res.on('data', (chunk) => (body += chunk))
              res.on('end', () => resolve({ status: res.statusCode!, body }))
            }
          )
          req.on('error', reject)
          req.end()
        })
      for (const [path, status, expected] of [
        ['/adapter-static', 200, { path: '/adapter-static' }],
        ['/native/one', 201, { id: 'one', privateMetadata: false }],
        ['/catch/one/two', 200, ['one', 'two']],
        ['/adapter-optional', 200, { params: null }],
        ['/adapter-optional/one/two', 200, { params: ['one', 'two'] }],
      ] as const) {
        const response = await get(path)
        expect(response.status).toBe(status)
        const body = JSON.parse(response.body)
        if (Array.isArray(expected)) {
          expect(body).toEqual(expected)
        } else {
          expect(body).toMatchObject(expected)
        }
      }
    }

    it('selects the routed Go handler and ignores client x-matched-path values', async () => {
      await expectForgedRoutingIgnored()
    })

    it('ignores client x-matched-path values when the router keeps internal headers', async () => {
      // With NEXT_PRIVATE_TEST_HEADERS, router-server keeps internal headers
      // such as x-matched-path, so only the route.go proxy (proxyNativeRequest)
      // stands between the client and the executable's route selection.
      // Hosted ingress strips those client headers before they reach Next.js,
      // so a deployment cannot exercise this inner proxy boundary in isolation.
      await next.stop()
      try {
        await next.start({
          skipBuild: true,
          env: { NEXT_PRIVATE_TEST_HEADERS: '1' },
        })
        await expectForgedRoutingIgnored()
      } finally {
        await next.stop()
        await next.start({ skipBuild: true })
      }
    })

    it('retries a transient worker startup failure in production', async () => {
      const trace = await next.readJSON('.next/next-server.js.nft.json')
      for (const filename of [
        'native-route.external.js',
        'native-route-proxy.js',
      ]) {
        expect(
          trace.files.some((file: string) =>
            file.replace(/\\/g, '/').endsWith(filename)
          )
        ).toBe(true)
      }
      await next.stop()
      try {
        await next.start({
          skipBuild: true,
          env: {
            NEXT_TEST_GO_STARTUP_FAIL_ONCE_PATH: join(
              next.testDir,
              'startup-once'
            ),
          },
        })
        expect((await next.fetch('/native/first-start')).status).toBe(500)
        expect((await data('/native/retried-start')).id).toBe('retried-start')
      } finally {
        await next.stop()
        await next.start({ skipBuild: true })
      }
    })

    it('starts relocated output without a Go toolchain', async () => {
      const manifest = JSON.parse(
        await next.readFile('.next/server/app-paths-manifest.json')
      )
      const entry = manifest['/(group)/native/[id]/route']
      const descriptor = JSON.parse(
        await next.readFile('.next/server/' + entry)
      )
      const trace = JSON.parse(
        await next.readFile('.next/server/' + entry + '.nft.json')
      )
      expect(trace.files).toHaveLength(1)
      expect(trace.files[0]).toContain('go-routes-')
      const metadata = await fs.stat(
        join(next.testDir, '.next/server', descriptor.executable)
      )
      if (process.platform !== 'win32')
        expect(metadata.mode & 0o111).not.toBe(0)
      await next.stop()
      await next.renameFolder('.next', '.next-relocated')
      const config = await next.readFile('next.config.ts')
      await next.patchFile(
        'next.config.ts',
        config.replace(
          'experimental:',
          "distDir: '.next-relocated',\n  experimental:"
        )
      )
      await next.start({
        skipBuild: true,
        env: { TURBOPACK_GO: '/missing-go-toolchain' },
      })
      expect((await data()).id).toBe('example')
    })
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
  }
})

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

// This suite moves source directories and starts a local server.
// @force-gate turbopack && !deploy
describe('native-route-go in src/app', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    env: { WATCHPACK_POLLING: '50' },
  })
  beforeAll(async () => {
    await fs.mkdir(join(next.testDir, 'src'))
    await next.renameFolder('app', 'src/app')
    await next.renameFolder('pages', 'src/pages')
    await next.renameFile('proxy.ts', 'src/proxy.ts')
    const helper = 'src/app/(group)/native/[id]/helper.go'
    await next.patchFile(
      helper,
      (await next.readFile(helper)).replace(
        'example.com/native-route/app/internal/visibility',
        'example.com/native-route/src/app/internal/visibility'
      )
    )
    await next.start()
  })
  it('discovers grouped native handlers below src/app', async () => {
    await retry(async () => {
      const response = await next.fetch('/native/source')
      expect(response.status).toBe(201)
      expect(await response.json()).toMatchObject({
        id: 'source',
        sibling: 'sibling-v1',
        proxy: '1',
      })
    }, 30_000)
  })
})

// These CLI checks mutate the fixture and run multiple build commands.
// @force-gate turbopack && !deploy
describe('native route diagnostics', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })
  it('highlights a legacy Go SDK import in route.go during a build', async () => {
    const file = 'app/(group)/native/[id]/route.go'
    const source = await next.readFile(file)
    await next.patchFile(
      file,
      source.replace('import (', 'import (\n\t_ "next/go/proxy"'),
      async () => {
        const result = await next.runCommand(['build', '--turbopack'], {
          env: {
            IS_WEBPACK_TEST: '',
            IS_TURBOPACK_TEST: '1',
            NEXT_RSPACK: '',
            NEXT_TEST_USE_RSPACK: '',
          },
        })
        expect(result.exitCode).not.toBe(0)
        const output = stripAnsi(result.cliOutput)
        expect(output).toContain(`${file}:4:4`)
        expect(output).toMatch(/\|\s*_ "next\/go\/proxy"/)
        expect(output).toContain(
          'Import `next/go/proxy` is no longer supported. Use `nextjs.org/go/proxy` instead.'
        )
      }
    )
  }, 240_000)

  it('reports each Go type error once with its own source frame in a build', async () => {
    const routes = await Promise.all(
      [
        ['app/(group)/native/[id]/route.go', 'missingNativeValue'],
        ['app/adapter-special/café a 100%/route.go', 'missingAdapterValue'],
      ].map(async ([file, name]) => {
        const source = await next.readFile(file)
        const invalidLine = `var _ = "préfix" + ${name}`
        return {
          file,
          name,
          source,
          invalidLine,
          line: source.trimEnd().split('\n').length + 2,
          column: Buffer.byteLength(invalidLine.split(name)[0]) + 1,
        }
      })
    )
    try {
      for (const { file, source, invalidLine } of routes) {
        await next.patchFile(file, `${source.trimEnd()}\n\n${invalidLine}\n`)
      }
      const result = await next.runCommand(['build', '--turbopack'], {
        env: {
          IS_WEBPACK_TEST: '',
          IS_TURBOPACK_TEST: '1',
          NEXT_RSPACK: '',
          NEXT_TEST_USE_RSPACK: '',
        },
      })
      expect(result.exitCode).not.toBe(0)
      const output = stripAnsi(result.cliOutput)
      for (const { file, name, invalidLine, line, column } of routes) {
        const title = `Go compiler error: undefined: ${name}`
        expect(output.split(title)).toHaveLength(2)
        expect(output).toContain(`${file}:${line}:${column}\nError: ${title}`)
        expect(output).toMatch(
          `> ${line} | ${invalidLine}\n${' '.repeat(String(line).length + 3)}|${' '.repeat(invalidLine.indexOf(name) + 1)}^`
        )
      }
      expect(output).not.toContain('# example.com/native-route')
      expect(output).not.toContain('turbopack-go-overlay-')
    } finally {
      for (const { file, source } of routes) {
        await next.patchFile(file, source)
      }
    }
  }, 240_000)

  it('reports Go routes without the experiment before invoking the compiler', async () => {
    const config = await next.readFile('next.config.ts')
    await next.patchFile(
      'next.config.ts',
      config.replace('goRoutes: true', 'goRoutes: false'),
      async () => {
        const result = await next.runCommand(['build', '--turbopack'], {
          env: {
            TURBOPACK_GO: '/missing-go-toolchain',
            IS_TURBOPACK_TEST: '1',
            IS_WEBPACK_TEST: '',
          },
        })
        expect(result.exitCode).not.toBe(0)
        expect(result.cliOutput).toContain(
          'route.go requires experimental.goRoutes: true'
        )
      }
    )
  })
  it('rejects static export output', async () => {
    await next.patchFile(
      'next.config.ts',
      (config) =>
        config!.replace('experimental:', "output: 'export',\n  experimental:"),
      async () => {
        const result = await next.runCommand(['build', '--turbopack'], {
          env: {
            TURBOPACK_GO: '/missing-go-toolchain',
            IS_TURBOPACK_TEST: '1',
            IS_WEBPACK_TEST: '',
          },
        })
        expect(result.exitCode).not.toBe(0)
        expect(result.cliOutput).toContain(
          '`route.go` and `proxy.go` do not support `output: "export"`'
        )
      }
    )
  })
  it('does not require Go or trace its runtime when no Go routes exist', async () => {
    const files = (
      await fs.readdir(join(next.testDir, 'app'), { recursive: true })
    ).filter((file) => file.endsWith('route.go'))
    try {
      for (const file of files) {
        await fs.rename(
          join(next.testDir, 'app', file),
          join(next.testDir, 'app', `${file}.disabled`)
        )
      }
      const result = await next.runCommand(['build', '--turbopack'], {
        env: {
          TURBOPACK_GO: '/missing-go-toolchain',
          IS_TURBOPACK_TEST: '1',
          IS_WEBPACK_TEST: '',
        },
      })
      if (result.exitCode !== 0) throw new Error(result.cliOutput)
      expect(result.exitCode).toBe(0)
      const trace = await next.readJSON('.next/next-server.js.nft.json')
      expect(
        trace.files.some((file: string) =>
          /native-route(?:\.external|-proxy)\.js$/.test(
            file.replace(/\\/g, '/')
          )
        )
      ).toBe(false)
    } finally {
      for (const file of files) {
        await fs.rename(
          join(next.testDir, 'app', `${file}.disabled`),
          join(next.testDir, 'app', file)
        )
      }
    }
  })
  it('reports unsupported native handlers when building with Webpack', async () => {
    const result = await next.runCommand(['build', '--webpack'], {
      env: {
        IS_TURBOPACK_TEST: '',
        IS_WEBPACK_TEST: '1',
        NEXT_RSPACK: '',
        NEXT_TEST_USE_RSPACK: '',
      },
    })
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout + result.stderr).toContain(
      'route.go requires Turbopack'
    )
  })
  it('rejects a named handler with an incompatible net/http signature', async () => {
    const path = 'app/methods/route.go'
    const source = await next.readFile(path)
    await next.patchFile(
      path,
      source
        .replace(
          'func GET(w http.ResponseWriter, r *http.Request)',
          'func GET(w http.ResponseWriter)'
        )
        .replace('func PUT(', 'func PUT[T any]('),
      async () => {
        const result = await next.runCommand(['build', '--turbopack'], {
          env: {
            IS_WEBPACK_TEST: '',
            IS_TURBOPACK_TEST: '1',
            NEXT_RSPACK: '',
            NEXT_TEST_USE_RSPACK: '',
          },
        })
        expect(result.exitCode).not.toBe(0)
        const output = result.stdout + result.stderr
        expect(output).toContain('cannot use GET')
        expect(stripAnsi(output)).toMatch(/app\/methods\/route\.go:\d+:6/)
        expect(output).toContain('func(http.ResponseWriter, *http.Request)')
        expect(stripAnsi(output)).toMatch(
          /cannot infer T .* expected func\(http\.ResponseWriter, \*http\.Request\)/
        )
        expect(output).not.toContain('.next-route-signature.go')
        expect(output).not.toContain('zz_next_route_dispatch.go')
        expect(output).not.toContain('turbopack-go-overlay-')
      }
    )
  })
  it.each(matchedPathCases.rejected)(
    'rejects $name in adapter builds',
    async ({ ids, diagnostic, adapterOnly }) => {
      // Adapter executables read x-matched-path as the Next.js server does,
      // which drops a leading /index from a static path, so /index/collide/docs
      // would select /collide/docs, a different handler than the one the
      // platform routed to. next start looks up the exact ID instead.
      const config = await next.readFile('next.config.ts')
      const source = `package route

import "net/http"

func GET(w http.ResponseWriter, r *http.Request) {}
`
      const build = () =>
        next.runCommand(['build', '--turbopack'], {
          env: {
            IS_WEBPACK_TEST: '',
            IS_TURBOPACK_TEST: '1',
            NEXT_RSPACK: '',
            NEXT_TEST_USE_RSPACK: '',
          },
        })
      try {
        for (const id of ids) await next.patchFile(`app${id}/route.go`, source)
        const selfHosted = await build()
        if (adapterOnly) {
          if (selfHosted.exitCode !== 0) throw new Error(selfHosted.cliOutput)
          expect(selfHosted.exitCode).toBe(0)
        } else {
          // General route validation rejects encoded dynamic-segment aliases
          // before next-api's Go-specific adapter checks, in either mode.
          expect(selfHosted.exitCode).not.toBe(0)
          expect(selfHosted.cliOutput).toContain(diagnostic)
        }
        await next.patchFile(
          'next.config.ts',
          config.replace(
            'experimental:',
            `adapterPath: ${JSON.stringify(join(next.testDir, 'capture-adapter.mjs'))},\n  experimental:`
          )
        )
        const result = await build()
        expect(result.exitCode).not.toBe(0)
        if (adapterOnly) {
          expect(result.cliOutput).toContain(
            'cannot be selected in adapter deployments'
          )
        }
        expect(stripAnsi(result.cliOutput)).toContain(diagnostic)
      } finally {
        await next.patchFile('next.config.ts', config)
        await next.deleteFile('app/collide')
        await next.deleteFile('app/index')
        await next.deleteFile('app/%69ndex')
      }
    }
  )
  it('rejects routes from different Go modules with an actionable diagnostic', async () => {
    await next.patchFile(
      'app/methods/go.mod',
      'module example.com/nested-methods\n\ngo 1.24\n',
      async () => {
        const result = await next.runCommand(['build', '--turbopack'], {
          env: { IS_TURBOPACK_TEST: '1', IS_WEBPACK_TEST: '' },
        })
        expect(result.exitCode).not.toBe(0)
        const output = stripAnsi(result.cliOutput)
        expect(output).toContain('must belong to one Go module')
        expect(output).toContain('app/methods/go.mod')
        expect(output).toContain('./go.mod')
        expect(output).toContain('using a single go.mod at the project root')
      }
    )
  })
  it('rejects duplicate generated Go package aliases instead of replacing a handler', async () => {
    // These directories have the same sanitized name and truncated xxh3 hash
    // (86c6fa2a) in go_package_alias. Keep them literal so this exercises the
    // next-api collision diagnostic without mocking the compiler or hasher.
    const directories = [
      'app/(alias-collision)/a_a_a_a_a-a-a-a_a-a-a_a_a_a-a_a_a-a_a_a_a_a_a',
      'app/(alias-collision)/a-a_a_a-a_a-a_a-a_a-a-a-a_a_a-a-a-a_a_a_a_a_a',
    ]
    try {
      for (const directory of directories) {
        await next.patchFile(
          `${directory}/route.go`,
          'package route\n\nimport "net/http"\n\nfunc GET(w http.ResponseWriter, r *http.Request) {}\n'
        )
      }
      const result = await next.runCommand(['build', '--turbopack'], {
        env: { IS_TURBOPACK_TEST: '1', IS_WEBPACK_TEST: '' },
      })
      expect(result.exitCode).not.toBe(0)
      expect(result.cliOutput).toContain('map to the same Go package path')
      expect(result.cliOutput).toContain('86c6fa2a')
      expect(result.cliOutput).toContain('Rename one of the route directories')
      for (const directory of directories) {
        expect(result.cliOutput).toContain(directory)
      }
    } finally {
      await next.deleteFile('app/(alias-collision)')
    }
  })
  it('diagnoses conflicting Go and TS handlers', async () => {
    await next.patchFile(
      'app/(group)/native/[id]/route.ts',
      'export function GET() { return new Response("conflict") }'
    )
    const result = await next.runCommand(['build', '--turbopack'], {
      env: {
        IS_WEBPACK_TEST: '',
        IS_TURBOPACK_TEST: '1',
        NEXT_RSPACK: '',
        NEXT_TEST_USE_RSPACK: '',
      },
    })
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout + result.stderr).toContain(
      'Conflicting App Router handlers'
    )
  })
})
