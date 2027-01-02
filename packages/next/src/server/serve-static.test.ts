/* eslint-env jest */
/**
 * @jest-environment node
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { buffer } from 'node:stream/consumers'
import { gunzipSync } from 'node:zlib'
import compression from 'next/dist/compiled/compression'
import { recursiveReadDir } from '../lib/recursive-readdir'
import { HTML_CONTENT_TYPE_HEADER } from '../lib/constants'
import { RSC_CONTENT_TYPE_HEADER } from '../client/components/app-router-headers'
import {
  computeCacheBustingSearchParam,
  computeLegacyCacheBustingSearchParam,
} from '../shared/lib/router/utils/cache-busting-search-param'
import RenderResult from './render-result'
import { sendRenderResult } from './send-payload'
import FileSystemCache from './lib/incremental-cache/file-system-cache'
import { nodeFs } from './lib/node-fs-methods'
import { getRouteCacheKey } from './lib/route-cache-key'
import { StaticRouteRegistry } from './lib/router-server'
import { CachedRouteKind, IncrementalCacheKind } from './response-cache'
import { RouteKind } from './route-kind'
import {
  buildProductionStaticAssetIndex,
  buildProductionStaticRouteIndex,
  canServeStaticRouteFast,
  resolveStaticRouteFile,
  serveStatic,
  serveStaticAssetFast,
  serveStaticRouteFast,
} from './serve-static'

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

// fetch adds Cache-Control: no-cache to conditional requests. Send the exact
// headers under test, and ignore only the server's wall-clock timestamp.
async function request(
  url: string,
  method: string,
  headers: http.OutgoingHttpHeaders = {}
) {
  const response = await new Promise<http.IncomingMessage>(
    (resolve, reject) => {
      http.request(url, { method, headers }, resolve).on('error', reject).end()
    }
  )
  const body = await buffer(response)
  delete response.headers.date
  return {
    status: response.statusCode,
    headers: response.headers,
    body: (body.length && response.headers['content-encoding'] === 'gzip'
      ? gunzipSync(body)
      : body
    ).toString(),
  }
}

async function readAssets(opts: {
  publicDir: string
  nextStaticDir: string
  generateEtags: boolean
  basePath: string
}) {
  return buildProductionStaticAssetIndex({
    ...opts,
    publicFiles: await recursiveReadDir(opts.publicDir),
    nextStaticFiles: await recursiveReadDir(opts.nextStaticDir),
  })
}

describe('production static file delivery', () => {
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

  it('leaves files below directory symlinks and hidden directories to send', async () => {
    fs.symlinkSync(
      path.join(publicDir, 'sub'),
      path.join(publicDir, 'link'),
      'junction'
    )
    fs.mkdirSync(path.join(publicDir, '.hidden'))
    fs.writeFileSync(path.join(publicDir, '.hidden', 'file.txt'), 'hidden')
    const index = await readAssets({
      publicDir,
      nextStaticDir,
      generateEtags: true,
      basePath: '',
    })
    expect(index.has('/link/hello%20world.txt')).toBe(false)
    expect(index.has('/.hidden/file.txt')).toBe(false)
    expect(index.has('/sub/hello%20world.txt')).toBe(true)

    const trailingSlashIndex = buildProductionStaticAssetIndex({
      publicDir: publicDir + path.sep,
      publicFiles: await recursiveReadDir(publicDir),
      nextStaticDir: nextStaticDir + path.sep,
      nextStaticFiles: await recursiveReadDir(nextStaticDir),
      generateEtags: true,
      basePath: '',
    })
    expect(trailingSlashIndex.has('/sub/hello%20world.txt')).toBe(true)
    expect(trailingSlashIndex.has('/link/hello%20world.txt')).toBe(false)
  })

  it('indexes public and _next/static files, excluding dotfiles, with exact send-compatible headers', async () => {
    const index = await readAssets({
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
    const index = await readAssets({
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

    // 304 via If-None-Match (and 200 when Cache-Control: no-cache is set, matching send)
    const etag = headRes.headers.get('etag')!
    const notModEtag = await request(`${url}/asset.json`, 'GET', {
      'if-none-match': etag,
    })
    expect(notModEtag.status).toBe(304)
    expect(notModEtag.body).toBe('')

    const noCacheEtag = await request(`${url}/asset.json`, 'GET', {
      'if-none-match': etag,
      'cache-control': 'no-cache',
    })
    expect(noCacheEtag.status).toBe(200)

    // 304 via If-Modified-Since
    const notModDate = await request(`${url}/asset.json`, 'GET', {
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
    fs.mkdirSync(path.join(serverDir, 'app', 'blog'), { recursive: true })
    fs.writeFileSync(
      path.join(serverDir, 'app', 'blog', '100%.html'),
      '<!DOCTYPE html><html><body>100%</body></html>'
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
        '/blog/100%': {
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
    expect(index.has('/blog/100%')).toBe(false)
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

    // Conditional GET with matching If-None-Match returns 304 Not Modified
    const notModRes = await request(`${url}/app-static`, 'GET', {
      'if-none-match': appEtag!,
    })
    expect(notModRes.status).toBe(304)
    expect(notModRes.headers.etag).toBe(appEtag)
    expect(notModRes.headers.vary).toBeTruthy()
    expect(notModRes.body).toBe('')

    // Cache-Control: no-cache bypasses 304 and returns 200
    const noCacheRes = await request(`${url}/app-static`, 'GET', {
      'if-none-match': appEtag!,
      'cache-control': 'no-cache',
    })
    expect(noCacheRes.status).toBe(200)
    expect(noCacheRes.body).toContain('App Static')

    // Non-matching If-None-Match returns 200 with full body
    const missEtagRes = await request(`${url}/app-static`, 'GET', {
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

    // Verify multiple Set-Cookie and Vary headers are preserved on the compression path
    const compServer = http.createServer(async (req, res) => {
      res.setHeader('Cache-Control', 'private')
      res.setHeader('Set-Cookie', 'preset=1; Path=/')
      res.setHeader('Vary', 'Origin')
      await serveStaticRouteFast(req, res, index.get('/api/static-route')!, {
        hasCompression: true,
      })
    })
    try {
      const compUrl = await listen(compServer)
      const compRes = await fetch(compUrl)
      expect(compRes.status).toBe(200)
      expect(compRes.headers.get('cache-control')).toBe('private')
      expect(compRes.headers.getSetCookie()).toEqual([
        'preset=1; Path=/',
        'a=1; Path=/',
        'b=2; Path=/',
      ])
      expect(compRes.headers.get('vary')).toContain('Origin')
      expect(compRes.headers.get('vary')).toContain('Accept-Language')
      expect(compRes.headers.get('vary')).toContain('rsc')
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

    const rangeRes = await request(`${url}/app-static`, 'GET', {
      range: 'bytes=0-3',
    })
    expect(rangeRes.status).toBe(299)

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

  it('does not collide literal percent filenames with encoded space filenames in static asset index', async () => {
    const pctPublicDir = path.join(tmpDir, 'public-pct')
    const pctStaticDir = path.join(tmpDir, 'static-pct')
    fs.mkdirSync(pctPublicDir, { recursive: true })
    fs.mkdirSync(pctStaticDir, { recursive: true })
    fs.writeFileSync(path.join(pctPublicDir, 'a%20b.txt'), 'literal-percent')
    fs.writeFileSync(path.join(pctPublicDir, 'a b.txt'), 'with-space')

    const index = await readAssets({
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
    const index = await readAssets({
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

    const initial = await request(`${url}/asset.json`, 'GET')
    expect(initial.status).toBe(200)
    const oldEtag = initial.headers.etag!
    expect(initial.body).toBe('{"ok":true}')

    // Modify file on disk with a new size and mtime
    const assetPath = path.join(publicDir, 'asset.json')
    fs.writeFileSync(assetPath, '{"ok":true,"updated":123}')
    const future = new Date(Date.now() + 5000)
    fs.utimesSync(assetPath, future, future)

    // Revalidating with old ETag must return 200 with updated bytes & new ETag
    const reval = await request(`${url}/asset.json`, 'GET', {
      'if-none-match': oldEtag,
    })
    expect(reval.status).toBe(200)
    expect(reval.body).toBe('{"ok":true,"updated":123}')
    expect(reval.headers.etag).not.toBe(oldEtag)

    // HEAD reflects updated Content-Length
    const headUpdated = await request(`${url}/asset.json`, 'HEAD')
    expect(headUpdated.status).toBe(200)
    expect(headUpdated.headers['content-length']).toBe(
      String('{"ok":true,"updated":123}'.length)
    )

    // Revalidating with new ETag returns 304
    const notMod = await request(`${url}/asset.json`, 'GET', {
      'if-none-match': reval.headers.etag!,
    })
    expect(notMod.status).toBe(304)

    // Deleting the file causes conditional GET and HEAD to fall back to 404
    fs.unlinkSync(assetPath)
    const afterDelete = await request(`${url}/asset.json`, 'GET', {
      'if-none-match': reval.headers.etag!,
    })
    expect(afterDelete.status).toBe(404)
  })

  it('falls back to send streaming when a mutable public file grows beyond 2MB or becomes a symlink', async () => {
    const index = await readAssets({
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
    let createdSymlink = false
    try {
      fs.symlinkSync(targetPath, assetPath)
      createdSymlink = true
    } catch (err: unknown) {
      // Creating file symlinks requires elevated privileges or Developer Mode on Windows.
      const code =
        typeof err === 'object' && err !== null && 'code' in err
          ? err.code
          : undefined
      if (process.platform !== 'win32' || code !== 'EPERM') {
        throw err
      }
    }
    if (createdSymlink) {
      const symRes = await fetch(`${url}/asset.json`)
      expect(symRes.status).toBe(200)
      expect(fallbackCalls).toBe(2)
      expect(await symRes.text()).toBe('hi there')
    }
  })

  it('falls back to send when custom ETag or Last-Modified headers are already set on res', async () => {
    const index = await readAssets({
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

    // Custom ETag must match If-None-Match: "custom-v1" and return 304 via send
    const etagRes = await request(`${url}/custom-etag`, 'GET', {
      'if-none-match': '"custom-v1"',
    })
    expect(etagRes.status).toBe(304)

    // Custom future Last-Modified must not falsely return 304 against an older If-Modified-Since
    const lmRes = await request(`${url}/custom-lm`, 'GET', {
      'if-modified-since': new Date(Date.now() + 60_000).toUTCString(),
    })
    expect(lmRes.status).toBe(200)
    expect(lmRes.body).toBe('{"ok":true}')
  })

  it.each([
    ['/revalidated', 'revalidated'],
    ['/', 'index'],
    ['/index/a', 'index/index/a'],
  ])('skips overridden %s without a build cache key', (pathname, file) => {
    const serverDir = path.join(tmpDir, '.next-persisted', 'server')
    const buildFile = path.join(serverDir, 'app', `${file}.html`)
    fs.mkdirSync(path.dirname(buildFile), { recursive: true })
    fs.writeFileSync(buildFile, '<html>stale build</html>')
    fs.writeFileSync(
      path.join(serverDir, 'app', 'fresh.html'),
      '<html>fresh build</html>'
    )
    // Simulate a persisted IncrementalCache override under server/route-cache/<kind>/<hash>/$/
    const overrideFile = path.join(
      serverDir,
      'route-cache',
      'APP_PAGE',
      'deadbeef',
      '$',
      `${file}.html`
    )
    fs.mkdirSync(path.dirname(overrideFile), { recursive: true })
    fs.writeFileSync(overrideFile, '<html>regenerated</html>')

    const buildIndex = () =>
      buildProductionStaticRouteIndex({
        serverDir,
        prerenderRoutes: {
          [pathname]: {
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

    const index = buildIndex()
    expect(index.has(pathname)).toBe(false)
    expect(index.has('/fresh')).toBe(true)
    fs.unlinkSync(overrideFile)
    expect(buildIndex().get(pathname)?.fsPath).toBe(buildFile)
  })

  it('keeps unmodified promoted build seeds indexed across restarts while excluding runtime overrides', async () => {
    const serverDir = path.join(tmpDir, '.next-promoted', 'server')
    fs.mkdirSync(path.join(serverDir, 'app', 'api'), { recursive: true })
    fs.mkdirSync(path.join(serverDir, 'pages'), { recursive: true })

    const appOwner = {
      kind: RouteKind.APP_PAGE,
      sourceRoute: '/app-static/page',
    } as const
    const appKey = getRouteCacheKey('/app-static', appOwner)
    fs.writeFileSync(
      path.join(serverDir, 'app', 'app-static.html'),
      '<html>app seed</html>'
    )
    fs.writeFileSync(
      path.join(serverDir, 'app', 'app-static.rsc'),
      'app seed rsc'
    )
    fs.writeFileSync(
      path.join(serverDir, 'app', 'app-static.meta'),
      JSON.stringify({
        headers: { 'x-nextjs-prerender': '1' },
        routeCache: { key: appKey, owner: appOwner, isFallback: false },
      })
    )

    const pagesOwner = {
      kind: RouteKind.PAGES,
      sourceRoute: '/pages-static',
    } as const
    const pagesKey = getRouteCacheKey('/pages-static', pagesOwner)
    fs.writeFileSync(
      path.join(serverDir, 'pages', 'pages-static.html'),
      '<html>pages seed</html>'
    )
    fs.writeFileSync(
      path.join(serverDir, 'pages', 'pages-static.json'),
      JSON.stringify({ pageProps: { v: 1 } })
    )
    fs.writeFileSync(
      path.join(serverDir, 'pages', 'pages-static.meta'),
      JSON.stringify({
        routeCache: { key: pagesKey, owner: pagesOwner, isFallback: false },
      })
    )

    const routeOwner = {
      kind: RouteKind.APP_ROUTE,
      sourceRoute: '/api/static-route/route',
    } as const
    const routeKey = getRouteCacheKey('/api/static-route', routeOwner)
    fs.writeFileSync(
      path.join(serverDir, 'app', 'api', 'static-route.body'),
      '{"ok":true}'
    )
    fs.writeFileSync(
      path.join(serverDir, 'app', 'api', 'static-route.meta'),
      JSON.stringify({
        status: 200,
        headers: { 'content-type': 'application/json' },
        routeCache: { key: routeKey, owner: routeOwner, isFallback: false },
      })
    )

    const fsCache = new FileSystemCache({
      _requestHeaders: {},
      flushToDisk: true,
      fs: nodeFs,
      serverDistDir: serverDir,
      revalidatedTags: [],
      maxMemoryCacheSize: 0,
    })

    // Read-only hits promote all three seeds into server/route-cache.
    expect(
      await fsCache.get(appKey, {
        kind: IncrementalCacheKind.APP_PAGE,
        isFallback: false,
      })
    ).not.toBeNull()
    expect(
      await fsCache.get(pagesKey, {
        kind: IncrementalCacheKind.PAGES,
        isFallback: false,
      })
    ).not.toBeNull()
    expect(
      await fsCache.get(routeKey, {
        kind: IncrementalCacheKind.APP_ROUTE,
        isFallback: false,
      })
    ).not.toBeNull()
    expect(fs.existsSync(path.join(serverDir, `${appKey}.html`))).toBe(true)
    expect(fs.existsSync(path.join(serverDir, `${pagesKey}.html`))).toBe(true)
    expect(fs.existsSync(path.join(serverDir, `${routeKey}.body`))).toBe(true)

    // An unrelated owner writing to the same pathname must not evict /app-static.
    const foreignKey = getRouteCacheKey('/app-static', {
      kind: RouteKind.PAGES,
      sourceRoute: '/[...slug]',
    })
    await fsCache.set(
      foreignKey,
      {
        kind: CachedRouteKind.PAGES,
        html: '<html>foreign catch-all</html>',
        pageData: {},
        headers: undefined,
        status: 200,
      },
      {
        isFallback: false,
        cacheControl: { revalidate: false, expire: undefined },
      }
    )

    const prerenderRoutes = {
      '/app-static': {
        routeType: 'page',
        response: 'complete',
        initialRevalidateSeconds: false as const,
      },
      '/pages-static': {
        initialRevalidateSeconds: false as const,
        dataRoute: '/_next/data/build/pages-static.json',
      },
      '/api/static-route': {
        routeType: 'route',
        response: 'complete',
        initialRevalidateSeconds: false as const,
      },
    }

    const promotedIndex = buildProductionStaticRouteIndex({
      serverDir,
      prerenderRoutes,
      generateEtags: true,
      poweredByHeader: true,
    })
    expect(promotedIndex.has('/app-static')).toBe(true)
    expect(promotedIndex.has('/pages-static')).toBe(true)
    expect(promotedIndex.has('/api/static-route')).toBe(true)

    // Modifying the promoted payload bytes (e.g. a crashed write) fails closed.
    const promotedPagesPath = path.join(serverDir, `${pagesKey}.html`)
    const originalPagesHtml = fs.readFileSync(promotedPagesPath, 'utf8')
    fs.writeFileSync(
      promotedPagesPath,
      originalPagesHtml.replace('seed', 'edit')
    )
    expect(
      buildProductionStaticRouteIndex({
        serverDir,
        prerenderRoutes,
        generateEtags: true,
        poweredByHeader: true,
      }).has('/pages-static')
    ).toBe(false)
    fs.writeFileSync(promotedPagesPath, originalPagesHtml)

    // A runtime FileSystemCache.set() removes meta.routeCache and excludes the
    // route even when the regenerated HTML happens to be byte-identical.
    await fsCache.set(
      appKey,
      {
        kind: CachedRouteKind.APP_PAGE,
        html: '<html>app seed</html>',
        rscData: Buffer.from('app seed rsc'),
        postponed: undefined,
        headers: { 'x-nextjs-prerender': '1' },
        status: 200,
        segmentData: undefined,
      },
      {
        isFallback: false,
        cacheControl: { revalidate: false, expire: undefined },
      }
    )
    const afterSetIndex = buildProductionStaticRouteIndex({
      serverDir,
      prerenderRoutes,
      generateEtags: true,
      poweredByHeader: true,
    })
    expect(afterSetIndex.has('/app-static')).toBe(false)
    expect(afterSetIndex.has('/pages-static')).toBe(true)
    expect(afterSetIndex.has('/api/static-route')).toBe(true)
  })

  it('honors wildcard If-None-Match: * on GET and HEAD even when generateEtags is false', async () => {
    const index = await readAssets({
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

    const getWildcard = await request(`${url}/asset.json`, 'GET', {
      'if-none-match': '*',
    })
    expect(getWildcard.status).toBe(304)
    expect(getWildcard.body).toBe('')

    const headWildcard = await request(`${url}/asset.json`, 'HEAD', {
      'if-none-match': '*',
    })
    expect(headWildcard.status).toBe(304)
    expect(headWildcard.body).toBe('')
  })

  const html = `<p>${'static'.repeat(300)}</p>`

  function indexStaticPage(generateEtags: boolean) {
    const serverDir = path.join(tmpDir, '.next', 'server')
    fs.mkdirSync(path.join(serverDir, 'pages'), { recursive: true })
    fs.writeFileSync(path.join(serverDir, 'pages', 'page.html'), html)
    return buildProductionStaticRouteIndex({
      serverDir,
      prerenderRoutes: {
        '/page': {
          initialRevalidateSeconds: false,
          dataRoute: '/_next/data/build/page.json',
        },
      },
      generateEtags,
      poweredByHeader: true,
    }).get('/page')!
  }

  it.each([
    { generateEtags: true, hasCompression: false },
    { generateEtags: true, hasCompression: true },
    { generateEtags: false, hasCompression: false },
    { generateEtags: false, hasCompression: true },
  ])(
    'matches send and sendRenderResult on GET and HEAD (ETags: $generateEtags, compression: $hasCompression)',
    async ({ generateEtags, hasCompression }) => {
      fs.writeFileSync(path.join(publicDir, 'asset.html'), html)
      const asset = (
        await readAssets({
          publicDir,
          nextStaticDir,
          generateEtags,
          basePath: '',
        })
      ).get('/asset.html')!
      const page = indexStaticPage(generateEtags)
      const compress = compression()
      server = http.createServer(async (req, res) => {
        const beforeDeliver = hasCompression
          ? () => {
              // @ts-expect-error not express req/res
              compress(req, res, () => {})
            }
          : undefined
        const opts = { hasCompression, beforeDeliver }
        if (req.url === '/asset') {
          await serveStaticAssetFast(req, res, asset, opts)
        } else if (req.url === '/page') {
          await serveStaticRouteFast(req, res, page, opts)
        } else if (req.url === '/send') {
          beforeDeliver?.()
          await serveStatic(req, res, '/asset.html', {
            root: publicDir,
            etag: generateEtags,
          })
        } else {
          beforeDeliver?.()
          res.setHeader('X-Nextjs-Cache', 'HIT')
          await sendRenderResult({
            req,
            res,
            result: RenderResult.fromStatic(html, HTML_CONTENT_TYPE_HEADER),
            generateEtags,
            poweredByHeader: true,
            cacheControl: { revalidate: false, expire: undefined },
          })
        }
      })
      const url = await listen(server)
      const older = { 'if-modified-since': 'Sat, 01 Jan 2000 00:00:00 GMT' }
      const current = { 'if-modified-since': asset.lastModified }
      for (const { fast, reference, etag } of [
        { fast: '/asset', reference: '/send', etag: asset.etag },
        { fast: '/page', reference: '/render', etag: page.etag },
      ]) {
        const matching = { 'if-none-match': etag ?? '*' }
        for (const method of ['GET', 'HEAD']) {
          for (const condition of [
            {},
            ...(etag ? [matching] : []),
            { 'if-none-match': '"other"' },
            { 'if-none-match': '*' },
            current,
            { ...matching, ...older },
            { ...matching, ...current },
            { 'if-none-match': '"other"', ...current },
            { ...matching, 'cache-control': 'max-age=0, no-cache' },
            { ...matching, 'cache-control': 'x-no-cache-test' },
          ]) {
            const headers = { ...condition, 'accept-encoding': 'gzip' }
            const [actual, expected] = await Promise.all([
              request(url + fast, method, headers),
              request(url + reference, method, headers),
            ])
            expect(actual).toEqual(expected)
          }
        }
      }
    }
  )

  it('delivers HEAD and 304 without reading, but leaves failed GETs untouched for fallback', async () => {
    const asset = (
      await readAssets({
        publicDir,
        nextStaticDir,
        generateEtags: true,
        basePath: '',
      })
    ).get('/_next/static/chunks/main.js')!
    const page = indexStaticPage(true)
    fs.unlinkSync(asset.fsPath)
    fs.unlinkSync(page.fsPath)

    server = http.createServer(async (req, res) => {
      const opts = {
        beforeDeliver: () => res.setHeader('X-Delivered', 'yes'),
        onErrorFallback: async () => {
          res.statusCode = 299
          res.end('fallback')
        },
      }
      if (req.url === '/asset') {
        await serveStaticAssetFast(req, res, asset, opts)
      } else {
        await serveStaticRouteFast(req, res, page, opts)
      }
    })
    const url = await listen(server)
    for (const pathname of ['/asset', '/page']) {
      const head = await request(url + pathname, 'HEAD')
      expect(head.status).toBe(200)
      expect(head.headers['x-delivered']).toBe('yes')
      const notModified = await request(url + pathname, 'GET', {
        'if-none-match': head.headers.etag,
      })
      expect(notModified.status).toBe(304)
      expect(notModified.headers['x-delivered']).toBe('yes')
      const fallback = await request(url + pathname, 'GET')
      expect(fallback.status).toBe(299)
      expect(fallback.body).toBe('fallback')
      expect(fallback.headers['x-delivered']).toBeUndefined()
      expect(fallback.headers.etag).toBeUndefined()
    }
  })

  it('indexes immutable App Page .rsc and lazy .segments/*.segment.rsc with exact headers, _rsc validation, and bypasses', async () => {
    const serverDir = path.join(tmpDir, '.next-rsc', 'server')
    const segmentsDir = path.join(serverDir, 'app', 'app-static.segments')
    fs.mkdirSync(path.join(serverDir, 'app', 'api'), { recursive: true })
    fs.mkdirSync(path.join(serverDir, 'pages'), { recursive: true })
    fs.mkdirSync(path.join(segmentsDir, 'app-static'), { recursive: true })

    const rscPayload = '0:{"b":"build-123","t":{"t":{"s":"__PAGE__"}}}\n'
    const treeSegmentPayload = '0:{"b":"build-123","t":{"t":{"s":""}}}\n'
    const pageSegmentPayload =
      '0:{"b":"build-123","t":{"t":{"s":"__PAGE__","d":{"r":"hello"}}}}\n'

    fs.writeFileSync(
      path.join(serverDir, 'app', 'app-static.html'),
      '<!DOCTYPE html><html><body>App Static</body></html>'
    )
    fs.writeFileSync(path.join(serverDir, 'app', 'app-static.rsc'), rscPayload)
    fs.writeFileSync(
      path.join(segmentsDir, '_tree.segment.rsc'),
      treeSegmentPayload
    )
    fs.writeFileSync(
      path.join(segmentsDir, 'app-static', '__PAGE__.segment.rsc'),
      pageSegmentPayload
    )
    fs.writeFileSync(
      path.join(serverDir, 'app', 'app-static.meta'),
      JSON.stringify({
        headers: {
          'x-nextjs-stale-time': '300',
          'x-nextjs-prerender': '1',
          'x-next-prelude-metadata': '0',
          'x-next-cache-tags': '_N_T_/layout,_N_T_/app-static',
        },
        segmentPaths: ['/_tree', '/app-static/__PAGE__'],
      })
    )
    fs.writeFileSync(
      path.join(serverDir, 'app', 'api', 'static-route.body'),
      '{"ok":true}'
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
          prefetchDataRoute: '/app-static.rsc',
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
      },
      generateEtags: true,
      poweredByHeader: true,
      deploymentId: 'dpl_test123',
    })

    const appRoute = index.get('/app-static')!
    expect(appRoute.rsc).toBeDefined()
    // Segment files are discovered lazily on first request, not at startup.
    expect(appRoute.segments).toBeUndefined()
    expect(appRoute.segmentPaths?.has('/_tree')).toBe(true)

    const compress = compression()
    let resolveOpts: Parameters<typeof resolveStaticRouteFile>[3] = {
      validateRSCRequestHeaders: true,
    }
    server = http.createServer(async (req, res) => {
      const rawUrl = req.url || '/'
      const queryStart = rawUrl.indexOf('?')
      const pathname = queryStart === -1 ? rawUrl : rawUrl.slice(0, queryStart)
      const rawQuery =
        queryStart === -1 ? undefined : rawUrl.slice(queryStart + 1)
      const route = index.get(pathname)
      const file = route
        ? resolveStaticRouteFile(req, route, rawQuery, resolveOpts)
        : null
      if (!file) {
        res.statusCode = 299
        res.end('fallback')
        return
      }
      await serveStaticRouteFast(req, res, file, {
        hasCompression: true,
        beforeDeliver: () => {
          // @ts-expect-error not express req/res
          compress(req, res, () => {})
        },
      })
    })
    const url = await listen(server)

    // Bare RSC: 1 with ?_rsc hits fast path with exact RSC headers.
    const bareRsc = await request(`${url}/app-static?_rsc`, 'GET', {
      rsc: '1',
    })
    expect(bareRsc.status).toBe(200)
    expect(bareRsc.body).toBe(rscPayload)
    expect(bareRsc.headers['content-type']).toBe(RSC_CONTENT_TYPE_HEADER)
    expect(bareRsc.headers['content-length']).toBe(
      String(Buffer.byteLength(rscPayload))
    )
    expect(bareRsc.headers['x-nextjs-cache']).toBe('HIT')
    expect(bareRsc.headers['x-nextjs-prerender']).toBe('1')
    expect(bareRsc.headers['x-nextjs-stale-time']).toBe('300')
    expect(bareRsc.headers['x-nextjs-deployment-id']).toBe('dpl_test123')
    expect(bareRsc.headers['cache-control']).toBe('s-maxage=31536000')
    expect(bareRsc.headers.vary).toContain('rsc')
    expect(bareRsc.headers['x-powered-by']).toBeUndefined()
    expect(bareRsc.headers.etag).toBeUndefined()
    expect(bareRsc.headers['x-next-prelude-metadata']).toBeUndefined()
    expect(bareRsc.headers['x-next-cache-tags']).toBeUndefined()
    expect(bareRsc.headers['x-nextjs-postponed']).toBeUndefined()

    // HTML response on the same entry still carries x-powered-by, etag, and x-next-prelude-metadata.
    const htmlRes = await request(`${url}/app-static`, 'GET')
    expect(htmlRes.status).toBe(200)
    expect(htmlRes.headers['content-type']).toBe(HTML_CONTENT_TYPE_HEADER)
    expect(htmlRes.headers['x-powered-by']).toBe('Next.js')
    expect(htmlRes.headers.etag).toBeTruthy()
    expect(htmlRes.headers['x-next-prelude-metadata']).toBe('0')
    expect(htmlRes.headers['x-nextjs-deployment-id']).toBeUndefined()

    // HEAD on .rsc returns 200 headers with empty body.
    const headRsc = await request(`${url}/app-static?_rsc`, 'HEAD', {
      rsc: '1',
    })
    expect(headRsc.status).toBe(200)
    expect(headRsc.headers['content-type']).toBe(RSC_CONTENT_TYPE_HEADER)
    expect(headRsc.headers['content-length']).toBe(
      String(Buffer.byteLength(rscPayload))
    )
    expect(headRsc.body).toBe('')

    // Missing, wrong, or duplicate _rsc falls back when validateRSCRequestHeaders is true.
    expect(
      (await request(`${url}/app-static`, 'GET', { rsc: '1' })).status
    ).toBe(299)
    expect(
      (await request(`${url}/app-static?_rsc=wrong`, 'GET', { rsc: '1' }))
        .status
    ).toBe(299)
    expect(
      (await request(`${url}/app-static?_rsc=&_rsc=`, 'GET', { rsc: '1' }))
        .status
    ).toBe(299)

    // Non-'1' RSC header falls back so BaseServer serves HTML.
    expect(
      (await request(`${url}/app-static?_rsc`, 'GET', { rsc: '0' })).status
    ).toBe(299)

    // Real client Link navigation with Next-Router-State-Tree + Next-URL + extra search params.
    const stateTree = encodeURIComponent(
      JSON.stringify(['', { children: ['__PAGE__', {}] }])
    )
    const navHash = await computeCacheBustingSearchParam(
      undefined,
      undefined,
      stateTree,
      '/home'
    )
    const navRes = await request(
      `${url}/app-static?tab=2&_rsc=${navHash}`,
      'GET',
      {
        rsc: '1',
        'next-router-state-tree': stateTree,
        'next-url': '/home',
      }
    )
    expect(navRes.status).toBe(200)
    expect(navRes.body).toBe(rscPayload)

    // Legacy non-secure-context hexHash is also accepted.
    const legacyNavHash = computeLegacyCacheBustingSearchParam(
      undefined,
      undefined,
      stateTree,
      '/home'
    )
    const legacyNavRes = await request(
      `${url}/app-static?_rsc=${legacyNavHash}`,
      'GET',
      {
        rsc: '1',
        'next-router-state-tree': stateTree,
        'next-url': '/home',
      }
    )
    expect(legacyNavRes.status).toBe(200)
    expect(legacyNavRes.body).toBe(rscPayload)

    // Segment prefetch (/_tree and /app-static/__PAGE__) returns x-nextjs-postponed: 2 without .meta headers.
    const treeHash = await computeCacheBustingSearchParam(
      '1',
      '/_tree',
      undefined,
      '/home'
    )
    const treeRes = await request(`${url}/app-static?_rsc=${treeHash}`, 'GET', {
      rsc: '1',
      'next-router-prefetch': '1',
      'next-router-segment-prefetch': '/_tree',
      'next-url': '/home',
    })
    expect(treeRes.status).toBe(200)
    expect(treeRes.body).toBe(treeSegmentPayload)
    expect(treeRes.headers['content-type']).toBe(RSC_CONTENT_TYPE_HEADER)
    expect(treeRes.headers['x-nextjs-postponed']).toBe('2')
    expect(treeRes.headers['x-nextjs-prerender']).toBe('1')
    expect(treeRes.headers['x-nextjs-cache']).toBe('HIT')
    expect(treeRes.headers['x-nextjs-deployment-id']).toBe('dpl_test123')
    expect(treeRes.headers['x-nextjs-stale-time']).toBeUndefined()
    expect(treeRes.headers['x-powered-by']).toBeUndefined()
    expect(appRoute.segments?.get('/_tree')).toBeDefined()

    const pageSegHash = await computeCacheBustingSearchParam(
      '1',
      '/app-static/__PAGE__',
      undefined,
      undefined
    )
    const pageSegRes = await request(
      `${url}/app-static?_rsc=${pageSegHash}`,
      'GET',
      {
        rsc: '1',
        'next-router-prefetch': '1',
        'next-router-segment-prefetch': '/app-static/__PAGE__',
      }
    )
    expect(pageSegRes.status).toBe(200)
    expect(pageSegRes.body).toBe(pageSegmentPayload)
    expect(pageSegRes.headers['x-nextjs-postponed']).toBe('2')

    // Unknown segment, path traversal, runtime prefetch ('2'), or segment header without prefetch: 1 fall back.
    for (const headers of [
      {
        rsc: '1',
        'next-router-prefetch': '1',
        'next-router-segment-prefetch': '/missing',
      },
      {
        rsc: '1',
        'next-router-prefetch': '1',
        'next-router-segment-prefetch': '/../app-static',
      },
      {
        rsc: '1',
        'next-router-prefetch': '2',
        'next-router-state-tree': stateTree,
      },
      {
        rsc: '1',
        'next-router-segment-prefetch': '/_tree',
      },
    ]) {
      const hash = await computeCacheBustingSearchParam(
        headers['next-router-prefetch'] as '1' | '2' | undefined,
        headers['next-router-segment-prefetch'],
        headers['next-router-state-tree'],
        undefined
      )
      const res = await request(
        `${url}/app-static?_rsc=${hash}`,
        'GET',
        headers
      )
      expect(res.status).toBe(299)
    }

    // Non-App-Page routes (Pages SSG, force-static App Routes) fall back on RSC: 1.
    expect(
      (await request(`${url}/pages-static?_rsc`, 'GET', { rsc: '1' })).status
    ).toBe(299)
    expect(
      (await request(`${url}/api/static-route?_rsc`, 'GET', { rsc: '1' }))
        .status
    ).toBe(299)

    // With validateRSCRequestHeaders: false, missing _rsc is fast-served.
    resolveOpts = { validateRSCRequestHeaders: false }
    const noParamRes = await request(`${url}/app-static`, 'GET', { rsc: '1' })
    expect(noParamRes.status).toBe(200)
    expect(noParamRes.body).toBe(rscPayload)

    // With cacheComponents, HTML-limited bots and instant testing cookie bypass fast path.
    resolveOpts = {
      validateRSCRequestHeaders: true,
      cacheComponents: true,
      exposeTestingApiInProductionBuild: true,
    }
    expect(
      (
        await request(`${url}/app-static?_rsc`, 'GET', {
          rsc: '1',
          'user-agent': 'Discordbot',
        })
      ).status
    ).toBe(299)
    expect(
      (
        await request(`${url}/app-static?_rsc`, 'GET', {
          rsc: '1',
          cookie: 'next-instant-navigation-testing=1',
        })
      ).status
    ).toBe(299)

    // With cacheComponents: true, routes without prefetchDataRoute skip .rsc indexing,
    // and routes with postponed state in .meta are excluded entirely.
    fs.writeFileSync(
      path.join(serverDir, 'app', 'postponed.html'),
      '<html>shell</html>'
    )
    fs.writeFileSync(
      path.join(serverDir, 'app', 'postponed.meta'),
      JSON.stringify({ postponed: '{"state":1}' })
    )
    const pprIndex = buildProductionStaticRouteIndex({
      serverDir,
      prerenderRoutes: {
        '/app-static': {
          routeType: 'page',
          response: 'complete',
          initialRevalidateSeconds: false,
          prefetchDataRoute: null,
        },
        '/postponed': {
          routeType: 'page',
          response: 'complete',
          initialRevalidateSeconds: false,
        },
      },
      generateEtags: true,
      poweredByHeader: true,
      cacheComponents: true,
    })
    expect(pprIndex.get('/app-static')?.rsc).toBeUndefined()
    expect(pprIndex.get('/app-static')?.segmentPaths?.has('/_tree')).toBe(true)
    expect(pprIndex.has('/postponed')).toBe(false)
  })

  it('rejects draft-mode bypass cookies passed as an array header', () => {
    expect(
      canServeStaticRouteFast({
        method: 'GET',
        headers: {
          cookie: ['session=1', '__prerender_bypass=secret'],
        },
      } as unknown as http.IncomingMessage)
    ).toBe(false)

    expect(
      canServeStaticRouteFast({
        method: 'GET',
        headers: {
          cookie: ['__next_preview_data=token'],
        },
      } as unknown as http.IncomingMessage)
    ).toBe(false)

    expect(
      canServeStaticRouteFast({
        method: 'GET',
        headers: {
          cookie: ['theme=dark', 'lang=en'],
        },
      } as unknown as http.IncomingMessage)
    ).toBe(true)
  })

  it('deduplicates array .meta headers and keeps array cache-control in 304 headers', () => {
    const serverDir = path.join(tmpDir, '.next', 'server')
    const appDir = path.join(serverDir, 'app')
    fs.mkdirSync(appDir, { recursive: true })
    fs.writeFileSync(path.join(appDir, 'arr-meta.html'), '<html>ok</html>')
    fs.writeFileSync(
      path.join(appDir, 'arr-meta.meta'),
      JSON.stringify({
        status: 200,
        headers: {
          'x-nextjs-cache': ['BAD-DUP'],
          'cache-control': ['public, max-age=60'],
          'set-cookie': ['a=1', 'b=2'],
        },
      })
    )

    const index = buildProductionStaticRouteIndex({
      serverDir,
      prerenderRoutes: {
        '/arr-meta': {
          initialRevalidateSeconds: false,
          initialStatus: 200,
          routeType: 'page',
          response: 'complete',
        },
      },
      generateEtags: true,
      poweredByHeader: true,
    })

    const meta = index.get('/arr-meta')
    expect(meta).toBeDefined()
    const xNextCount = meta!.rawHeaders200.filter(
      (v, i) => i % 2 === 0 && v === 'x-nextjs-cache'
    ).length
    expect(xNextCount).toBe(1)

    const cc304Idx = meta!.rawHeaders304.indexOf('cache-control')
    expect(cc304Idx).not.toBe(-1)
    expect(meta!.rawHeaders304[cc304Idx + 1]).toBe('public, max-age=60')
  })

  it('evicts /index and /index/* static routes from StaticRouteRegistry on scoped cache writes', () => {
    const registry = new StaticRouteRegistry()
    for (const pubPath of ['/', '/index', '/index/foo', '/index/a/b']) {
      const index = new Map([
        [
          pubPath,
          {
            pathname: pubPath,
            fsPath: '',
            size: 0,
            etag: undefined,
            cacheTags: undefined,
            couldBeIntercepted: false,
            rawHeaders200: [],
            rawHeaders304: [],
          },
        ],
      ])
      registry.indexes.add(index)
      const cacheKey = getRouteCacheKey(pubPath, {
        kind: RouteKind.APP_PAGE,
        sourceRoute: '/index/[...slug]/page',
      })
      registry.onSet(cacheKey)
      expect(index.has(pubPath)).toBe(false)
      registry.indexes.delete(index)
    }
  })

  it('skips applyCompression on 304 Not Modified while preserving compression on 200 and forwarding pathname to onErrorFallback', async () => {
    const bodyText = 'console.log("' + 'x'.repeat(2048) + '");\n'
    fs.writeFileSync(
      path.join(nextStaticDir, 'chunks', 'main.js'),
      bodyText,
      'utf8'
    )
    const asset = (
      await readAssets({
        publicDir,
        nextStaticDir,
        generateEtags: true,
        basePath: '',
      })
    ).get('/_next/static/chunks/main.js')!
    const page = indexStaticPage(true)

    const compress = compression()
    let applyCount = 0
    const fallbackPathnames: Array<string | undefined> = []
    const sharedOpts = {
      applyCompression: (
        req: http.IncomingMessage,
        res: http.ServerResponse
      ) => {
        applyCount++
        // @ts-expect-error compression expects express-style req/res
        compress(req, res, () => {})
      },
      onErrorFallback: async (
        _req: http.IncomingMessage,
        res: http.ServerResponse,
        pathname?: string
      ) => {
        fallbackPathnames.push(pathname)
        res.statusCode = 299
        res.end('fallback')
      },
    }

    server = http.createServer(async (req, res) => {
      if (req.url === '/asset') {
        await serveStaticAssetFast(req, res, asset, sharedOpts)
      } else if (req.url === '/page') {
        await serveStaticRouteFast(req, res, page, sharedOpts)
      } else if (req.url === '/send') {
        // @ts-expect-error compression expects express-style req/res
        compress(req, res, () => {})
        await serveStatic(req, res, '/chunks/main.js', {
          root: nextStaticDir,
          etag: true,
        })
      } else {
        // @ts-expect-error compression expects express-style req/res
        compress(req, res, () => {})
        res.setHeader('X-Nextjs-Cache', 'HIT')
        await sendRenderResult({
          req,
          res,
          result: RenderResult.fromStatic(html, HTML_CONTENT_TYPE_HEADER),
          generateEtags: true,
          poweredByHeader: true,
          cacheControl: { revalidate: false, expire: undefined },
        })
      }
    })
    const url = await listen(server)

    // 1. 304 on immutable static asset skips applyCompression and matches send.
    applyCount = 0
    const [asset304, send304] = await Promise.all([
      request(url + '/asset', 'GET', {
        'if-none-match': asset.etag!,
        'accept-encoding': 'gzip',
      }),
      request(url + '/send', 'GET', {
        'if-none-match': asset.etag!,
        'accept-encoding': 'gzip',
      }),
    ])
    expect(applyCount).toBe(0)
    expect(asset304.status).toBe(304)
    expect(asset304.body.length).toBe(0)
    expect(asset304.headers.etag).toBe(send304.headers.etag)
    expect(asset304.headers.vary).toBe(send304.headers.vary)
    expect(asset304.headers['content-encoding']).toBeUndefined()

    // 2. 304 on prerendered static route skips applyCompression and matches sendRenderResult.
    applyCount = 0
    const [page304, render304] = await Promise.all([
      request(url + '/page', 'GET', {
        'if-none-match': page.etag!,
        'accept-encoding': 'gzip',
      }),
      request(url + '/render', 'GET', {
        'if-none-match': page.etag!,
        'accept-encoding': 'gzip',
      }),
    ])
    expect(applyCount).toBe(0)
    expect(page304).toEqual(render304)

    // 3. 200 GET still applies compression and gzips the payload.
    applyCount = 0
    const asset200 = await request(url + '/asset', 'GET', {
      'accept-encoding': 'gzip',
    })
    expect(applyCount).toBe(1)
    expect(asset200.status).toBe(200)
    expect(asset200.headers['content-encoding']).toBe('gzip')

    applyCount = 0
    const page200 = await request(url + '/page', 'GET', {
      'accept-encoding': 'gzip',
    })
    expect(applyCount).toBe(1)
    expect(page200.status).toBe(200)
    expect(page200.headers['content-encoding']).toBe('gzip')

    // 4. Missing file forwards pathname to static onErrorFallback.
    fs.unlinkSync(asset.fsPath)
    fs.unlinkSync(page.fsPath)
    const missingAsset = await request(url + '/asset', 'GET', {})
    const missingPage = await request(url + '/page', 'GET', {})
    expect(missingAsset.status).toBe(299)
    expect(missingPage.status).toBe(299)
    expect(fallbackPathnames).toEqual(['/_next/static/chunks/main.js', '/page'])
  })
})

describe('compiled send loading', () => {
  // Regression test: the vendored `send` bundle used to throw an EvalError
  // at load time under `--disallow-code-generation-from-strings` because
  // `depd` generates its deprecation wrappers with `new Function(...)`.
  it('loads under --disallow-code-generation-from-strings', () => {
    const compiledDir = path.join(__dirname, '../compiled')
    // The checked-in bundle references its externals as
    // `next/dist/compiled/*`. Map those back to the sibling checked-in
    // bundles so this test does not depend on a `dist` build.
    const script = [
      `const Module = require('node:module')`,
      `const path = require('node:path')`,
      `const compiledDir = process.argv[1]`,
      `const resolveFilename = Module._resolveFilename`,
      `Module._resolveFilename = function (request, ...args) {`,
      `  if (request.startsWith('next/dist/compiled/')) {`,
      `    return require.resolve(`,
      `      path.join(compiledDir, request.slice('next/dist/compiled/'.length))`,
      `    )`,
      `  }`,
      `  return resolveFilename.call(this, request, ...args)`,
      `}`,
      `const send = require(path.join(compiledDir, 'send'))`,
      `console.log(send.mime.lookup('index.html'))`,
    ].join('\n')

    const output = execFileSync(
      process.execPath,
      ['--disallow-code-generation-from-strings', '-e', script, compiledDir],
      { encoding: 'utf8' }
    )
    expect(output.trim()).toBe('text/html')
  })
})
