/* eslint-env jest */
/**
 * @jest-environment node
 */
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import {
  buildProductionStaticAssetIndex,
  buildProductionStaticRouteIndex,
  canServeStaticRouteFast,
  serveStatic,
  serveStaticAssetFast,
  serveStaticRouteFast,
} from './serve-static'

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

describe('Nitro-style production static asset index & fast delivery', () => {
  let tmpDir: string
  let publicDir: string
  let nextStaticDir: string
  let server: http.Server | undefined

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'next-serve-static-'))
    publicDir = path.join(tmpDir, 'public')
    nextStaticDir = path.join(tmpDir, '.next', 'static')
    fs.mkdirSync(path.join(publicDir, 'sub'), { recursive: true })
    fs.mkdirSync(path.join(nextStaticDir, 'chunks'), { recursive: true })
    fs.mkdirSync(path.join(nextStaticDir, 'service-worker'), {
      recursive: true,
    })
    fs.writeFileSync(path.join(publicDir, 'asset.json'), '{"ok":true}')
    fs.writeFileSync(path.join(publicDir, '.secret'), 'hidden')
    fs.writeFileSync(path.join(publicDir, 'sub', 'hello world.txt'), 'hi there')
    fs.writeFileSync(
      path.join(nextStaticDir, 'chunks', 'main.js'),
      'console.log(1)'
    )
    fs.writeFileSync(
      path.join(nextStaticDir, 'service-worker', 'sw.js'),
      '// sw'
    )
  })

  afterEach(async () => {
    if (server) {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server!.close(() => resolve()))
      server = undefined
    }
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('indexes public and _next/static files, excluding dotfiles, with exact send-compatible headers', async () => {
    const index = buildProductionStaticAssetIndex({
      publicDir,
      nextStaticDir,
      generateEtags: true,
      basePath: '',
    })

    expect(index.has('/.secret')).toBe(false)
    expect(index.has('/asset.json')).toBe(true)
    expect(index.has('/sub/hello%20world.txt')).toBe(true)
    expect(index.has('/_next/static/chunks/main.js')).toBe(true)
    expect(index.has('/_next/static/service-worker/sw.js')).toBe(true)

    const fastAsset = index.get('/asset.json')!
    server = http.createServer(async (req, res) => {
      if (req.url === '/fast') {
        const result = serveStaticAssetFast(req, res, fastAsset)
        expect(result).not.toBe(false)
        await result
      } else {
        await serveStatic(req, res, '/asset.json', {
          root: publicDir,
          etag: true,
        })
      }
    })
    const url = await listen(server)
    const [fastRes, sendRes] = await Promise.all([
      fetch(`${url}/fast`),
      fetch(`${url}/send`),
    ])

    expect(fastRes.status).toBe(200)
    expect(await fastRes.text()).toBe('{"ok":true}')
    for (const h of [
      'content-type',
      'content-length',
      'etag',
      'last-modified',
      'cache-control',
      'accept-ranges',
    ]) {
      expect(fastRes.headers.get(h)).toBe(sendRes.headers.get(h))
    }
  })

  it('supports HEAD, 304 If-None-Match / If-Modified-Since, immutable _next/static, and falls back on Range / POST', async () => {
    const index = buildProductionStaticAssetIndex({
      publicDir,
      nextStaticDir,
      generateEtags: true,
      basePath: '/docs',
    })

    server = http.createServer(async (req, res) => {
      const asset = index.get(req.url || '')
      if (!asset) {
        res.statusCode = 404
        res.end('not found')
        return
      }
      const served = serveStaticAssetFast(req, res, asset)
      if (served === false) {
        res.statusCode = 299
        res.end('fallback')
        return
      }
      await served
    })
    const url = await listen(server)

    // HEAD
    const headRes = await fetch(`${url}/asset.json`, { method: 'HEAD' })
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get('content-length')).toBe('11')
    expect(await headRes.text()).toBe('')

    const httpGet = (
      reqPath: string,
      headers: Record<string, string>
    ): Promise<{ status: number; body: string }> =>
      new Promise((resolve, reject) => {
        const parsed = new URL(reqPath, url)
        const req = http.request(
          {
            host: parsed.hostname,
            port: Number(parsed.port),
            path: parsed.pathname,
            method: 'GET',
            headers,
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

    // 304 via If-None-Match (and 200 when Cache-Control: no-cache is set, matching send)
    const etag = headRes.headers.get('etag')!
    const notModEtag = await httpGet('/asset.json', { 'if-none-match': etag })
    expect(notModEtag.status).toBe(304)
    expect(notModEtag.body).toBe('')

    const noCacheEtag = await httpGet('/asset.json', {
      'if-none-match': etag,
      'cache-control': 'no-cache',
    })
    expect(noCacheEtag.status).toBe(200)

    // 304 via If-Modified-Since
    const notModDate = await httpGet('/asset.json', {
      'if-modified-since': new Date(Date.now() + 60_000).toUTCString(),
    })
    expect(notModDate.status).toBe(304)

    // Immutable /_next/static and service-worker headers
    const chunkRes = await fetch(`${url}/_next/static/chunks/main.js`)
    expect(chunkRes.headers.get('cache-control')).toBe(
      'public, max-age=31536000, immutable'
    )
    expect(await chunkRes.text()).toBe('console.log(1)')

    const swRes = await fetch(`${url}/_next/static/service-worker/sw.js`)
    expect(swRes.headers.get('cache-control')).toBe(
      'public, max-age=0, must-revalidate'
    )
    expect(swRes.headers.get('service-worker-allowed')).toBe('/docs')

    // Range and POST fall back to standard pipeline
    const rangeRes = await fetch(`${url}/asset.json`, {
      headers: { range: 'bytes=0-3' },
    })
    expect(rangeRes.status).toBe(299)

    const postRes = await fetch(`${url}/asset.json`, { method: 'POST' })
    expect(postRes.status).toBe(299)
  })

  it('indexes immutable App Pages, Pages SSG, and force-static App Routes with exact headers, 304, HEAD, and bypasses', async () => {
    const serverDir = path.join(tmpDir, '.next', 'server')
    fs.mkdirSync(path.join(serverDir, 'app', 'api'), { recursive: true })
    fs.mkdirSync(path.join(serverDir, 'pages'), { recursive: true })

    fs.writeFileSync(
      path.join(serverDir, 'app', 'app-static.html'),
      '<!DOCTYPE html><html><body>App Static</body></html>'
    )
    fs.writeFileSync(
      path.join(serverDir, 'app', 'app-static.meta'),
      JSON.stringify({
        headers: {
          'x-nextjs-stale-time': '300',
          'x-nextjs-prerender': '1',
          'x-next-cache-tags': '_N_T_/layout,_N_T_/app-static',
        },
      })
    )
    fs.writeFileSync(
      path.join(serverDir, 'app', 'api', 'static-route.body'),
      '{"ok":true}'
    )
    fs.writeFileSync(
      path.join(serverDir, 'app', 'api', 'static-route.meta'),
      JSON.stringify({
        status: 200,
        headers: {
          'content-type': 'application/json',
          vary: 'Accept-Language',
          'set-cookie': ['a=1; Path=/', 'b=2; Path=/'],
          'x-next-cache-tags': '_N_T_/api/static-route',
        },
      })
    )
    fs.writeFileSync(
      path.join(serverDir, 'pages', 'pages-static.html'),
      '<!DOCTYPE html><html><body>Pages Static</body></html>'
    )

    const index = buildProductionStaticRouteIndex({
      serverDir,
      prerenderRoutes: {
        '/app-static': {
          routeType: 'page',
          response: 'complete',
          initialRevalidateSeconds: false,
        },
        '/api/static-route': {
          routeType: 'route',
          response: 'complete',
          initialRevalidateSeconds: false,
        },
        '/pages-static': {
          initialRevalidateSeconds: false,
          dataRoute: '/_next/data/build/pages-static.json',
        },
        '/isr-route': {
          routeType: 'page',
          response: 'complete',
          initialRevalidateSeconds: 60,
        },
        '/_not-found': {
          routeType: 'page',
          response: 'complete',
          initialStatus: 404,
          initialRevalidateSeconds: false,
        },
        '/404': {
          routeType: 'page',
          response: 'complete',
          initialRevalidateSeconds: false,
          dataRoute: '/_next/data/build/404.json',
        },
        '/500': {
          routeType: 'page',
          response: 'complete',
          initialRevalidateSeconds: false,
          dataRoute: '/_next/data/build/500.json',
        },
      },
      generateEtags: true,
      poweredByHeader: true,
    })

    // Verify interceptionRoutePatterns appends next-url to Vary for interceptable App pages
    const interceptableIndex = buildProductionStaticRouteIndex({
      serverDir,
      prerenderRoutes: {
        '/app-static': {
          routeType: 'page',
          response: 'complete',
          initialRevalidateSeconds: false,
        },
      },
      generateEtags: true,
      poweredByHeader: true,
      interceptionRoutePatterns: [/^\/app-static(?:\/)?$/],
    })
    const interceptableVaryIdx =
      interceptableIndex.get('/app-static')!.rawHeaders200.indexOf('vary') + 1
    expect(
      interceptableIndex.get('/app-static')!.rawHeaders200[interceptableVaryIdx]
    ).toContain('next-url')

    expect(index.has('/app-static')).toBe(true)
    expect(index.has('/api/static-route')).toBe(true)
    expect(index.has('/pages-static')).toBe(true)
    expect(index.has('/isr-route')).toBe(false)
    expect(index.has('/_not-found')).toBe(false)
    expect(index.has('/404')).toBe(false)
    expect(index.has('/500')).toBe(false)
    expect(index.get('/app-static')!.cacheTags?.has('_N_T_/app-static')).toBe(
      true
    )

    server = http.createServer(async (req, res) => {
      const route = index.get(req.url || '')
      if (!route || !canServeStaticRouteFast(req)) {
        res.statusCode = 299
        res.end('fallback')
        return
      }
      await serveStaticRouteFast(req, res, route)
    })
    const url = await listen(server)

    // App Router static page
    const appRes = await fetch(`${url}/app-static`)
    expect(appRes.status).toBe(200)
    expect(appRes.headers.get('x-nextjs-cache')).toBe('HIT')
    expect(appRes.headers.get('x-powered-by')).toBe('Next.js')
    expect(appRes.headers.get('cache-control')).toBe('s-maxage=31536000')
    expect(appRes.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(appRes.headers.get('x-next-cache-tags')).toBeNull()
    const appEtag = appRes.headers.get('etag')
    expect(appEtag).toBeTruthy()
    expect(await appRes.text()).toContain('App Static')

    // HEAD request on static route returns headers with empty body
    const headRes = await fetch(`${url}/app-static`, { method: 'HEAD' })
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get('x-nextjs-cache')).toBe('HIT')
    expect(headRes.headers.get('etag')).toBe(appEtag)
    expect(await headRes.text()).toBe('')

    const httpGet = (
      reqPath: string,
      headers: Record<string, string>
    ): Promise<{
      status: number
      headers: http.IncomingHttpHeaders
      body: string
    }> =>
      new Promise((resolve, reject) => {
        const parsed = new URL(reqPath, url)
        const req = http.request(
          {
            host: parsed.hostname,
            port: Number(parsed.port),
            path: parsed.pathname,
            method: 'GET',
            headers,
          },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (c) => chunks.push(c))
            res.on('end', () =>
              resolve({
                status: res.statusCode || 0,
                headers: res.headers,
                body: Buffer.concat(chunks).toString('utf8'),
              })
            )
          }
        )
        req.on('error', reject)
        req.end()
      })

    // Conditional GET with matching If-None-Match returns 304 Not Modified
    const notModRes = await httpGet('/app-static', {
      'if-none-match': appEtag!,
    })
    expect(notModRes.status).toBe(304)
    expect(notModRes.headers.etag).toBe(appEtag)
    expect(notModRes.headers.vary).toBeTruthy()
    expect(notModRes.body).toBe('')

    // Cache-Control: no-cache bypasses 304 and returns 200
    const noCacheRes = await httpGet('/app-static', {
      'if-none-match': appEtag!,
      'cache-control': 'no-cache',
    })
    expect(noCacheRes.status).toBe(200)
    expect(noCacheRes.body).toContain('App Static')

    // Non-matching If-None-Match returns 200 with full body
    const missEtagRes = await httpGet('/app-static', {
      'if-none-match': '"other"',
    })
    expect(missEtagRes.status).toBe(200)
    expect(missEtagRes.body).toContain('App Static')

    // Force-static App Route (preserves custom Vary + multiple Set-Cookie headers)
    const apiRes = await fetch(`${url}/api/static-route`)
    expect(apiRes.status).toBe(200)
    expect(apiRes.headers.get('content-type')).toBe('application/json')
    expect(apiRes.headers.get('x-nextjs-cache')).toBe('HIT')
    expect(apiRes.headers.get('x-powered-by')).toBeNull()
    expect(apiRes.headers.get('vary')).toContain('Accept-Language')
    expect(apiRes.headers.get('vary')).toContain('rsc')
    expect(apiRes.headers.getSetCookie()).toEqual([
      'a=1; Path=/',
      'b=2; Path=/',
    ])
    expect(await apiRes.text()).toBe('{"ok":true}')

    // Verify multiple Set-Cookie headers are also preserved on the compression path
    const compServer = http.createServer(async (req, res) => {
      await serveStaticRouteFast(req, res, index.get('/api/static-route')!, {
        hasCompression: true,
      })
    })
    try {
      const compUrl = await listen(compServer)
      const compRes = await fetch(compUrl)
      expect(compRes.status).toBe(200)
      expect(compRes.headers.getSetCookie()).toEqual([
        'a=1; Path=/',
        'b=2; Path=/',
      ])
      expect(compRes.headers.get('vary')).toContain('Accept-Language')
    } finally {
      compServer.closeAllConnections()
      await new Promise<void>((resolve) => compServer.close(() => resolve()))
    }

    // Pages SSG static page
    const pagesRes = await fetch(`${url}/pages-static`)
    expect(pagesRes.status).toBe(200)
    expect(pagesRes.headers.get('x-nextjs-cache')).toBe('HIT')
    expect(pagesRes.headers.get('x-powered-by')).toBe('Next.js')
    expect(await pagesRes.text()).toContain('Pages Static')

    // Bypass checks: RSC, draft-mode cookie, POST, x-prerender-revalidate
    expect(
      (await fetch(`${url}/app-static`, { headers: { rsc: '1' } })).status
    ).toBe(299)
    expect(
      (
        await fetch(`${url}/app-static`, {
          headers: { cookie: '__prerender_bypass=abc' },
        })
      ).status
    ).toBe(299)
    expect((await fetch(`${url}/app-static`, { method: 'POST' })).status).toBe(
      299
    )
    expect(
      (
        await fetch(`${url}/app-static`, {
          headers: { 'x-prerender-revalidate': 'token' },
        })
      ).status
    ).toBe(299)
    expect(
      (
        await fetch(`${url}/app-static`, {
          headers: { 'next-url': '/feed' },
        })
      ).status
    ).toBe(299)
  })

  it('does not collide literal percent filenames with encoded space filenames in static asset index', () => {
    const pctPublicDir = path.join(tmpDir, 'public-pct')
    const pctStaticDir = path.join(tmpDir, 'static-pct')
    fs.mkdirSync(pctPublicDir, { recursive: true })
    fs.mkdirSync(pctStaticDir, { recursive: true })
    fs.writeFileSync(path.join(pctPublicDir, 'a%20b.txt'), 'literal-percent')
    fs.writeFileSync(path.join(pctPublicDir, 'a b.txt'), 'with-space')

    const index = buildProductionStaticAssetIndex({
      publicDir: pctPublicDir,
      nextStaticDir: pctStaticDir,
      generateEtags: true,
      basePath: '',
    })

    // /a%20b.txt decodes to `a b.txt`, while /a%2520b.txt decodes to `a%20b.txt`.
    expect(index.get('/a%20b.txt')?.fsPath).toBe(
      path.join(pctPublicDir, 'a b.txt')
    )
    expect(index.get('/a%2520b.txt')?.fsPath).toBe(
      path.join(pctPublicDir, 'a%20b.txt')
    )
    expect(index.has('/a b.txt')).toBe(false)
  })

  it('refreshes validators for mutable public files on modification and falls back on deletion', async () => {
    const index = buildProductionStaticAssetIndex({
      publicDir,
      nextStaticDir,
      generateEtags: true,
      basePath: '',
    })
    expect(index.get('/asset.json')?.isImmutable).toBe(false)
    expect(index.get('/_next/static/chunks/main.js')?.isImmutable).toBe(true)

    server = http.createServer(async (req, res) => {
      const asset = index.get(req.url || '')
      if (!asset) {
        res.statusCode = 404
        res.end('not found')
        return
      }
      const served = serveStaticAssetFast(req, res, asset, {
        onErrorFallback: async () => {
          index.delete(req.url || '')
          res.statusCode = 404
          res.end('deleted')
        },
      })
      if (served === false) {
        res.statusCode = 299
        res.end('fallback')
        return
      }
      await served
    })
    const url = await listen(server)

    const httpReq = (
      method: string,
      reqPath: string,
      headers: Record<string, string> = {}
    ): Promise<{
      status: number
      headers: http.IncomingHttpHeaders
      body: string
    }> =>
      new Promise((resolve, reject) => {
        const parsed = new URL(reqPath, url)
        const req = http.request(
          {
            host: parsed.hostname,
            port: Number(parsed.port),
            path: parsed.pathname,
            method,
            headers,
          },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (c) => chunks.push(c))
            res.on('end', () =>
              resolve({
                status: res.statusCode || 0,
                headers: res.headers,
                body: Buffer.concat(chunks).toString('utf8'),
              })
            )
          }
        )
        req.on('error', reject)
        req.end()
      })

    const initial = await httpReq('GET', '/asset.json')
    expect(initial.status).toBe(200)
    const oldEtag = initial.headers.etag!
    expect(initial.body).toBe('{"ok":true}')

    // Modify file on disk with a new size and mtime
    const assetPath = path.join(publicDir, 'asset.json')
    fs.writeFileSync(assetPath, '{"ok":true,"updated":123}')
    const future = new Date(Date.now() + 5000)
    fs.utimesSync(assetPath, future, future)

    // Revalidating with old ETag must return 200 with updated bytes & new ETag
    const reval = await httpReq('GET', '/asset.json', {
      'if-none-match': oldEtag,
    })
    expect(reval.status).toBe(200)
    expect(reval.body).toBe('{"ok":true,"updated":123}')
    expect(reval.headers.etag).not.toBe(oldEtag)

    // HEAD reflects updated Content-Length
    const headUpdated = await httpReq('HEAD', '/asset.json')
    expect(headUpdated.status).toBe(200)
    expect(headUpdated.headers['content-length']).toBe(
      String('{"ok":true,"updated":123}'.length)
    )

    // Revalidating with new ETag returns 304
    const notMod = await httpReq('GET', '/asset.json', {
      'if-none-match': reval.headers.etag!,
    })
    expect(notMod.status).toBe(304)

    // Deleting the file causes conditional GET and HEAD to fall back to 404
    fs.unlinkSync(assetPath)
    const afterDelete = await httpReq('GET', '/asset.json', {
      'if-none-match': reval.headers.etag!,
    })
    expect(afterDelete.status).toBe(404)
  })

  it('falls back to send streaming when a mutable public file grows beyond 2MB or becomes a symlink', async () => {
    const index = buildProductionStaticAssetIndex({
      publicDir,
      nextStaticDir,
      generateEtags: true,
      basePath: '',
    })
    const fastAsset = index.get('/asset.json')!
    expect(fastAsset).toBeDefined()

    let fallbackCalls = 0
    server = http.createServer(async (req, res) => {
      const served = serveStaticAssetFast(req, res, fastAsset, {
        preserveExistingHeaders: true,
        onErrorFallback: () => {
          fallbackCalls++
          return serveStatic(req, res, '/asset.json', {
            root: publicDir,
            etag: true,
          })
        },
      })
      if (served !== false) {
        await served
      }
    })
    const url = await listen(server)

    // Grow public/asset.json beyond the 2MB fast-path threshold after startup
    const largePayload = 'x'.repeat(2 * 1024 * 1024 + 64)
    const assetPath = path.join(publicDir, 'asset.json')
    fs.writeFileSync(assetPath, largePayload)

    const grownRes = await fetch(`${url}/asset.json`)
    expect(grownRes.status).toBe(200)
    expect(fallbackCalls).toBe(1)
    expect((await grownRes.text()).length).toBe(largePayload.length)

    // Replace public/asset.json with a symlink; lstat must trigger fallback instead of fast read
    const targetPath = path.join(publicDir, 'sub', 'hello world.txt')
    fs.unlinkSync(assetPath)
    fs.symlinkSync(targetPath, assetPath)
    const symRes = await fetch(`${url}/asset.json`)
    expect(symRes.status).toBe(200)
    expect(fallbackCalls).toBe(2)
    expect(await symRes.text()).toBe('hi there')
  })

  it('falls back to send when custom ETag or Last-Modified headers are already set on res', async () => {
    const index = buildProductionStaticAssetIndex({
      publicDir,
      nextStaticDir,
      generateEtags: true,
      basePath: '',
    })
    const fastAsset = index.get('/asset.json')!

    server = http.createServer(async (req, res) => {
      if (req.url === '/custom-etag') {
        res.setHeader('ETag', '"custom-v1"')
      } else if (req.url === '/custom-lm') {
        res.setHeader(
          'Last-Modified',
          new Date(Date.now() + 3600_000).toUTCString()
        )
      }
      const served = serveStaticAssetFast(req, res, fastAsset, {
        preserveExistingHeaders: true,
      })
      if (served !== false) {
        await served
        return
      }
      await serveStatic(req, res, '/asset.json', {
        root: publicDir,
        etag: true,
      })
    })
    const url = await listen(server)

    const httpGet = (
      reqPath: string,
      headers: Record<string, string>
    ): Promise<{ status: number; body: string }> =>
      new Promise((resolve, reject) => {
        const parsed = new URL(reqPath, url)
        const req = http.request(
          {
            host: parsed.hostname,
            port: Number(parsed.port),
            path: parsed.pathname,
            method: 'GET',
            headers,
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

    // Custom ETag must match If-None-Match: "custom-v1" and return 304 via send
    const etagRes = await httpGet('/custom-etag', {
      'if-none-match': '"custom-v1"',
    })
    expect(etagRes.status).toBe(304)

    // Custom future Last-Modified must not falsely return 304 against an older If-Modified-Since
    const lmRes = await httpGet('/custom-lm', {
      'if-modified-since': new Date(Date.now() + 60_000).toUTCString(),
    })
    expect(lmRes.status).toBe(200)
    expect(lmRes.body).toBe('{"ok":true}')
  })

  it('excludes routes that already have a persisted route-cache override from the startup index', () => {
    const serverDir = path.join(tmpDir, '.next-persisted', 'server')
    fs.mkdirSync(path.join(serverDir, 'app'), { recursive: true })
    fs.writeFileSync(
      path.join(serverDir, 'app', 'revalidated.html'),
      '<html>stale build</html>'
    )
    fs.writeFileSync(
      path.join(serverDir, 'app', 'fresh.html'),
      '<html>fresh build</html>'
    )
    // Simulate a persisted IncrementalCache override under server/route-cache/<kind>/<hash>/$/
    const overrideDir = path.join(
      serverDir,
      'route-cache',
      'APP_PAGE',
      'deadbeef',
      '$'
    )
    fs.mkdirSync(overrideDir, { recursive: true })
    fs.writeFileSync(
      path.join(overrideDir, 'revalidated.html'),
      '<html>regenerated</html>'
    )

    const index = buildProductionStaticRouteIndex({
      serverDir,
      prerenderRoutes: {
        '/revalidated': {
          routeType: 'page',
          response: 'complete',
          initialRevalidateSeconds: false,
        },
        '/fresh': {
          routeType: 'page',
          response: 'complete',
          initialRevalidateSeconds: false,
        },
      },
      generateEtags: true,
      poweredByHeader: true,
    })

    expect(index.has('/revalidated')).toBe(false)
    expect(index.has('/fresh')).toBe(true)
  })

  it('honors wildcard If-None-Match: * on GET and HEAD even when generateEtags is false', async () => {
    const index = buildProductionStaticAssetIndex({
      publicDir,
      nextStaticDir,
      generateEtags: false,
      basePath: '',
    })
    const fastAsset = index.get('/asset.json')!
    expect(fastAsset.etag).toBeUndefined()

    server = http.createServer(async (req, res) => {
      const served = serveStaticAssetFast(req, res, fastAsset)
      expect(served).not.toBe(false)
      await served
    })
    const url = await listen(server)

    const rawReq = (
      method: string,
      headers: Record<string, string>
    ): Promise<{ status: number; body: string }> =>
      new Promise((resolve, reject) => {
        const parsed = new URL('/asset.json', url)
        const req = http.request(
          {
            host: parsed.hostname,
            port: Number(parsed.port),
            path: parsed.pathname,
            method,
            headers,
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

    const getWildcard = await rawReq('GET', { 'if-none-match': '*' })
    expect(getWildcard.status).toBe(304)
    expect(getWildcard.body).toBe('')

    const headWildcard = await rawReq('HEAD', { 'if-none-match': '*' })
    expect(headWildcard.status).toBe(304)
    expect(headWildcard.body).toBe('')
  })

  it('preserves 304 ETag, Cache-Control, and Last-Modified headers when compression middleware wraps writeHead', async () => {
    const compression =
      require('next/dist/compiled/compression') as typeof import('next/dist/compiled/compression')
    const compress = compression()
    const index = buildProductionStaticAssetIndex({
      publicDir,
      nextStaticDir,
      generateEtags: true,
      basePath: '',
    })
    const fastAsset = index.get('/asset.json')!

    server = http.createServer(async (req, res) => {
      const served = serveStaticAssetFast(req, res, fastAsset, {
        hasCompression: true,
        beforeDeliver: () => {
          // @ts-expect-error not express req/res
          compress(req, res, () => {})
        },
      })
      expect(served).not.toBe(false)
      await served
    })
    const url = await listen(server)

    const rawGet = (
      headers: Record<string, string> = {}
    ): Promise<{
      status: number
      headers: http.IncomingHttpHeaders
      body: string
    }> =>
      new Promise((resolve, reject) => {
        const parsed = new URL('/asset.json', url)
        const req = http.request(
          {
            host: parsed.hostname,
            port: Number(parsed.port),
            path: parsed.pathname,
            method: 'GET',
            headers,
          },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (c) => chunks.push(c))
            res.on('end', () =>
              resolve({
                status: res.statusCode || 0,
                headers: res.headers,
                body: Buffer.concat(chunks).toString('utf8'),
              })
            )
          }
        )
        req.on('error', reject)
        req.end()
      })

    const initial = await rawGet()
    expect(initial.status).toBe(200)
    const notMod = await rawGet({ 'if-none-match': initial.headers.etag! })
    expect(notMod.status).toBe(304)
    expect(notMod.headers.etag).toBe(initial.headers.etag)
    expect(notMod.headers['cache-control']).toBe('public, max-age=0')
    expect(notMod.headers['last-modified']).toBe(
      initial.headers['last-modified']
    )
    expect(notMod.headers['c']).toBeUndefined()
  })
})
