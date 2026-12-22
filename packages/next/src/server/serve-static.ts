import fs from 'node:fs'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'http'
import send from 'next/dist/compiled/send'
import { encodeURIPath } from '../shared/lib/encode-uri-path'
import { normalizePathSep } from '../shared/lib/page-path/normalize-path-sep'
import { generateETag } from './lib/etag'
import { NEXT_CACHE_TAGS_HEADER } from '../lib/constants'
import { isInterceptionRouteAppPath } from '../shared/lib/router/utils/interception-routes'
import { ROUTE_CACHE_DIRECTORY } from './lib/route-cache-key'

// TODO: Remove this once "send" has updated the "mime", or next.js use custom version of "mime"
// Although "mime" has already add avif in version 2.4.7, "send" is still using mime@1.6.0
send.mime.define({
  'image/avif': ['avif'],
  'image/x-icns': ['icns'],
  'image/jxl': ['jxl'],
  'image/heic': ['heic'],
})

export function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  opts?: Parameters<typeof send>[2]
): Promise<void> {
  return new Promise((resolve, reject) => {
    send(req, filePath, opts)
      .on('directory', () => {
        // We don't allow directories to be read.
        const err: any = new Error('No directory access')
        err.code = 'ENOENT'
        reject(err)
      })
      .on('error', reject)
      .pipe(res)
      .on('finish', resolve)
  })
}

export const getContentType: (extWithoutDot: string) => string | null =
  'getType' in send.mime
    ? (extWithoutDot: string) => send.mime.getType(extWithoutDot)
    : // TODO(as-any): pre-existing cast, not yet reviewed
      // eslint-disable-next-line @next/internal/no-as-any
      (extWithoutDot: string) => (send.mime as any).lookup(extWithoutDot)

export const getExtension: (contentType: string) => string | null =
  'getExtension' in send.mime
    ? (contentType: string) => send.mime.getExtension(contentType)
    : // TODO(as-any): pre-existing cast, not yet reviewed
      // eslint-disable-next-line @next/internal/no-as-any
      (contentType: string) => (send.mime as any).extension(contentType)

// Files above this size fall back to streaming via `send` to avoid large
// single-buffer allocations.
const MAX_FAST_STATIC_FILE_SIZE = 2 * 1024 * 1024

export interface StaticAssetMeta {
  fsPath: string
  itemPath: string
  size: number
  mtimeMs: number
  mtimeSecMs: number
  lastModified: string
  etag: string | undefined
  contentType: string
  cacheControl: string
  serviceWorkerAllowed: string | undefined
  isImmutable: boolean
  generateEtags: boolean
  rawHeaders200: string[]
  rawHeaders304: string[]
}

function buildStaticAssetRawHeaders(meta: {
  size: number
  lastModified: string
  etag: string | undefined
  contentType: string
  cacheControl: string
  serviceWorkerAllowed: string | undefined
}): { rawHeaders200: string[]; rawHeaders304: string[] } {
  const rawHeaders200: string[] = [
    'accept-ranges',
    'bytes',
    'cache-control',
    meta.cacheControl,
  ]
  const rawHeaders304: string[] = ['cache-control', meta.cacheControl]
  if (meta.serviceWorkerAllowed) {
    rawHeaders200.push('service-worker-allowed', meta.serviceWorkerAllowed)
    rawHeaders304.push('service-worker-allowed', meta.serviceWorkerAllowed)
  }
  rawHeaders200.push('last-modified', meta.lastModified)
  rawHeaders304.push('last-modified', meta.lastModified)
  if (meta.etag) {
    rawHeaders200.push('etag', meta.etag)
    rawHeaders304.push('etag', meta.etag)
  }
  rawHeaders200.push(
    'content-type',
    meta.contentType,
    'content-length',
    String(meta.size)
  )
  return { rawHeaders200, rawHeaders304 }
}

function refreshMutableAssetFromStat(
  asset: StaticAssetMeta,
  stat: fs.Stats
): void {
  const mtimeMs = stat.mtime.getTime()
  if (mtimeMs === asset.mtimeMs && stat.size === asset.size) {
    return
  }
  asset.size = stat.size
  asset.mtimeMs = mtimeMs
  asset.mtimeSecMs = Math.floor(mtimeMs / 1000) * 1000
  asset.lastModified = stat.mtime.toUTCString()
  asset.etag = asset.generateEtags
    ? `W/"${stat.size.toString(16)}-${mtimeMs.toString(16)}"`
    : undefined
  const built = buildStaticAssetRawHeaders(asset)
  asset.rawHeaders200 = built.rawHeaders200
  asset.rawHeaders304 = built.rawHeaders304
}

function lookupContentTypeWithCharset(fsPath: string): string {
  const mimeApi = send.mime as typeof send.mime & {
    lookup?: (p: string) => string
    getType?: (ext: string) => string | null
    charsets?: { lookup?: (type: string) => string | undefined }
  }
  const type: string =
    typeof mimeApi.lookup === 'function'
      ? mimeApi.lookup(fsPath)
      : mimeApi.getType?.(path.extname(fsPath).slice(1)) ||
        'application/octet-stream'
  const charset: string | undefined =
    typeof mimeApi.charsets?.lookup === 'function'
      ? mimeApi.charsets.lookup(type)
      : undefined
  return charset ? `${type}; charset=${charset}` : type
}

function hasDotSegment(relPath: string): boolean {
  if (relPath.startsWith('.')) return true
  return relPath.includes('/.') || relPath.includes('\\.')
}

function indexStaticDirectory(
  rootDir: string,
  urlPrefix: string,
  isNextStatic: boolean,
  generateEtags: boolean,
  basePath: string,
  out: Map<string, StaticAssetMeta>
): void {
  if (!fs.existsSync(rootDir)) return
  const stack: Array<{ abs: string; rel: string }> = [{ abs: rootDir, rel: '' }]
  while (stack.length > 0) {
    const current = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(current.abs, { withFileTypes: true })
    } catch {
      continue
    }
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      // Preserve send's default `dotfiles: 'ignore'` security policy by
      // letting dotfile requests fall through to `send`.
      if (entry.name.charCodeAt(0) === 46 /* '.' */) continue
      const abs = path.join(current.abs, entry.name)
      const rel = current.rel
        ? `${current.rel}/${entry.name}`
        : `/${entry.name}`
      if (entry.isDirectory()) {
        stack.push({ abs, rel })
        continue
      }
      // Only index regular files; let symlinks fall back to `send`.
      if (!entry.isFile()) continue
      let stat: fs.Stats
      try {
        stat = fs.lstatSync(abs)
      } catch {
        continue
      }
      if (!stat.isFile()) continue
      if (hasDotSegment(rel)) continue

      const encodedRel = encodeURIPath(normalizePathSep(rel))
      const urlPath = urlPrefix ? `${urlPrefix}${encodedRel}` : encodedRel
      // Earlier directories (nextStaticFolder) take precedence over later ones (publicFolder).
      if (out.has(urlPath)) continue

      const mtimeMs = stat.mtime.getTime()
      const mtimeSecMs = Math.floor(mtimeMs / 1000) * 1000
      const lastModified = stat.mtime.toUTCString()
      const etag = generateEtags
        ? `W/"${stat.size.toString(16)}-${mtimeMs.toString(16)}"`
        : undefined
      const contentType = lookupContentTypeWithCharset(abs)

      let cacheControl = 'public, max-age=0'
      let serviceWorkerAllowed: string | undefined
      let isImmutable = false
      if (isNextStatic) {
        if (encodedRel.startsWith('/service-worker/')) {
          cacheControl = 'public, max-age=0, must-revalidate'
          serviceWorkerAllowed = basePath || '/'
        } else {
          cacheControl = 'public, max-age=31536000, immutable'
          isImmutable = true
        }
      }

      const { rawHeaders200, rawHeaders304 } = buildStaticAssetRawHeaders({
        size: stat.size,
        lastModified,
        etag,
        contentType,
        cacheControl,
        serviceWorkerAllowed,
      })

      const meta: StaticAssetMeta = {
        fsPath: abs,
        itemPath: encodedRel,
        size: stat.size,
        mtimeMs,
        mtimeSecMs,
        lastModified,
        etag,
        contentType,
        cacheControl,
        serviceWorkerAllowed,
        isImmutable,
        generateEtags,
        rawHeaders200,
        rawHeaders304,
      }
      out.set(urlPath, meta)
    }
  }
}

/**
 * Pre-indexes production static assets (`/_next/static` and `public/`) with
 * their MIME type, ETag, Last-Modified, Cache-Control, and Content-Length
 * metadata once at startup, mirroring Nitro's static asset manifest.
 */
export function buildProductionStaticAssetIndex(opts: {
  publicDir: string
  nextStaticDir: string
  generateEtags: boolean
  basePath: string
}): Map<string, StaticAssetMeta> {
  const index = new Map<string, StaticAssetMeta>()
  // Precedence matches filesystem.ts: nextStaticFolder before publicFolder.
  indexStaticDirectory(
    opts.nextStaticDir,
    '/_next/static',
    true,
    opts.generateEtags,
    opts.basePath,
    index
  )
  indexStaticDirectory(
    opts.publicDir,
    '',
    false,
    opts.generateEtags,
    opts.basePath,
    index
  )
  return index
}

function matchesIfNoneMatch(header: string, etag: string): boolean {
  const trimmed = header.trim()
  if (trimmed === '*') return true
  const opaque = etag.startsWith('W/') ? etag.slice(2) : etag
  if (!trimmed.includes(',')) {
    const candidate = trimmed.startsWith('W/') ? trimmed.slice(2) : trimmed
    return candidate === opaque
  }
  const parts = trimmed.split(',')
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i].trim()
    const candidate = p.startsWith('W/') ? p.slice(2) : p
    if (candidate === opaque) return true
  }
  return false
}

function isNotModified(req: IncomingMessage, asset: StaticAssetMeta): boolean {
  const headers = req.headers
  const cc = headers['cache-control']
  if (typeof cc === 'string' && cc.includes('no-cache')) {
    return false
  }
  const ifNoneMatch = headers['if-none-match']
  if (typeof ifNoneMatch === 'string') {
    if (ifNoneMatch.trim() === '*') return true
    if (!asset.etag) return false
    return matchesIfNoneMatch(ifNoneMatch, asset.etag)
  }
  const ifModifiedSince = headers['if-modified-since']
  if (typeof ifModifiedSince === 'string') {
    const since = Date.parse(ifModifiedSince)
    if (!Number.isNaN(since) && asset.mtimeSecMs <= since) {
      return true
    }
  }
  return false
}

const RESOLVED_VOID = Promise.resolve()

/**
 * Nitro-style fast static file delivery: evaluates conditional GET/HEAD
 * headers from pre-indexed metadata (zero `fs.stat`) and serves full bodies
 * via a single `fs.readFile` + `writeHead` + `end(Buffer)` without `SendStream`
 * or `createReadStream().pipe(res)`. Returns `false` when the request should
 * fall back to `serveStatic` (e.g. `Range`, `If-Match`, large files, or
 * non-GET/HEAD methods).
 */
export function canServeStaticAssetFast(
  req: IncomingMessage,
  asset: StaticAssetMeta
): boolean {
  const method = req.method
  if (method !== 'GET' && method !== 'HEAD') return false
  if (asset.size > MAX_FAST_STATIC_FILE_SIZE) return false
  const headers = req.headers
  return (
    headers.range === undefined &&
    headers['if-match'] === undefined &&
    headers['if-unmodified-since'] === undefined
  )
}

function deliverStaticAssetFast(
  req: IncomingMessage,
  res: ServerResponse,
  asset: StaticAssetMeta,
  preserve: boolean,
  hasCompression: boolean,
  beforeDeliver?: () => void,
  onErrorFallback?: () => Promise<unknown>
): Promise<void> {
  const method = req.method

  // Conditional 304 Not Modified (zero read I/O)
  if (isNotModified(req, asset)) {
    beforeDeliver?.()
    if (preserve || hasCompression || res.getHeaderNames().length > 0) {
      if (!res.hasHeader('cache-control')) {
        res.setHeader('Cache-Control', asset.cacheControl)
      }
      if (
        asset.serviceWorkerAllowed &&
        !res.hasHeader('service-worker-allowed')
      ) {
        res.setHeader('Service-Worker-Allowed', asset.serviceWorkerAllowed)
      }
      if (!res.hasHeader('last-modified')) {
        res.setHeader('Last-Modified', asset.lastModified)
      }
      if (asset.etag && !res.hasHeader('etag')) {
        res.setHeader('ETag', asset.etag)
      }
      res.statusCode = 304
      res.end()
    } else {
      res.writeHead(304, asset.rawHeaders304)
      res.end()
    }
    return RESOLVED_VOID
  }

  // HEAD request (zero read I/O)
  if (method === 'HEAD') {
    beforeDeliver?.()
    if (preserve || hasCompression || res.getHeaderNames().length > 0) {
      applyStaticHeaders(res, asset, asset.size)
      res.statusCode = 200
      res.end()
    } else {
      res.writeHead(200, asset.rawHeaders200)
      res.end()
    }
    return RESOLVED_VOID
  }

  // GET request: single fs.readFile + single writeHead + end(Buffer)
  return new Promise<void>((resolve, reject) => {
    fs.readFile(asset.fsPath, (err, data) => {
      if (err) {
        if (onErrorFallback) {
          onErrorFallback().then(
            () => resolve(),
            (fallbackErr) => reject(fallbackErr)
          )
        } else {
          reject(err)
        }
        return
      }
      if (res.destroyed || res.writableEnded) {
        resolve()
        return
      }
      beforeDeliver?.()
      if (preserve || hasCompression || res.getHeaderNames().length > 0) {
        applyStaticHeaders(res, asset, data.byteLength)
        res.statusCode = 200
        res.end(data)
        resolve()
        return
      }
      if (data.byteLength === asset.size) {
        res.writeHead(200, asset.rawHeaders200)
      } else {
        const updated = asset.rawHeaders200.slice()
        updated[updated.length - 1] = String(data.byteLength)
        res.writeHead(200, updated)
      }
      res.end(data)
      resolve()
    })
  })
}

export function serveStaticAssetFast(
  req: IncomingMessage,
  res: ServerResponse,
  asset: StaticAssetMeta,
  opts?: {
    hasCompression?: boolean
    preserveExistingHeaders?: boolean
    beforeDeliver?: () => void
    onErrorFallback?: () => Promise<unknown>
  }
): false | Promise<void> {
  if (!canServeStaticAssetFast(req, asset)) {
    return false
  }

  const preserve = Boolean(opts?.preserveExistingHeaders)
  if (preserve && (res.hasHeader('etag') || res.hasHeader('last-modified'))) {
    return false
  }
  const hasCompression = Boolean(opts?.hasCompression)

  // Immutable /_next/static/* build assets never change after startup, so skip fs.lstat.
  if (asset.isImmutable) {
    return deliverStaticAssetFast(
      req,
      res,
      asset,
      preserve,
      hasCompression,
      opts?.beforeDeliver,
      opts?.onErrorFallback
    )
  }

  // Mutable public/* and service-worker/* assets refresh stat validators on each
  // request via lstat so replaced, symlinked, grown (>2MB), or deleted files
  // never return stale 304/HEAD responses or bypass fallback streaming.
  return new Promise<void>((resolve, reject) => {
    fs.lstat(asset.fsPath, (err, stat) => {
      if (err || !stat.isFile() || stat.size > MAX_FAST_STATIC_FILE_SIZE) {
        if (opts?.onErrorFallback) {
          opts.onErrorFallback().then(
            () => resolve(),
            (fallbackErr) => reject(fallbackErr)
          )
        } else {
          reject(err ?? new Error('Static asset is no longer eligible'))
        }
        return
      }
      if (res.destroyed || res.writableEnded) {
        resolve()
        return
      }
      refreshMutableAssetFromStat(asset, stat)
      deliverStaticAssetFast(
        req,
        res,
        asset,
        preserve,
        hasCompression,
        opts?.beforeDeliver,
        opts?.onErrorFallback
      ).then(resolve, reject)
    })
  })
}

function applyStaticHeaders(
  res: ServerResponse,
  asset: StaticAssetMeta,
  byteLength: number
): void {
  if (!res.hasHeader('accept-ranges')) {
    res.setHeader('Accept-Ranges', 'bytes')
  }
  if (!res.hasHeader('cache-control')) {
    res.setHeader('Cache-Control', asset.cacheControl)
  }
  if (asset.serviceWorkerAllowed && !res.hasHeader('service-worker-allowed')) {
    res.setHeader('Service-Worker-Allowed', asset.serviceWorkerAllowed)
  }
  if (!res.hasHeader('last-modified')) {
    res.setHeader('Last-Modified', asset.lastModified)
  }
  if (asset.etag && !res.hasHeader('etag')) {
    res.setHeader('ETag', asset.etag)
  }
  if (!res.hasHeader('content-type')) {
    res.setHeader('Content-Type', asset.contentType)
  }
  if (!res.hasHeader('content-length')) {
    res.setHeader('Content-Length', byteLength)
  }
}

/**
 * Process-wide `globalThis` slot bridging `IncrementalCache` mutations inside
 * compiled route-module bundles back to `router-server`'s in-process static
 * route index. Route modules and `router-server` are bundled separately so
 * module-level state is not shared across them; `Symbol.for(...)` on
 * `globalThis` lets `IncrementalCache.set()` and `revalidateTag()` evict stale
 * fast-path entries synchronously without a circular import or shared chunk.
 */
export const STATIC_ROUTE_INVALIDATOR_SYMBOL = Symbol.for(
  'next.staticRouteInvalidator'
)

export interface StaticRouteInvalidator {
  onSet(pathname: string): void
  onRevalidateTag(tags: string | string[]): void
}

export interface StaticRouteMeta {
  pathname: string
  fsPath: string
  size: number
  etag: string | undefined
  cacheTags: Set<string> | undefined
  rawHeaders200: string[]
  rawHeaders304: string[]
}

const APP_ROUTER_VARY =
  'rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch'
const APP_ROUTER_INTERCEPTABLE_VARY = `${APP_ROUTER_VARY}, next-url`
const STATIC_CACHE_CONTROL = 's-maxage=31536000'
const INTERNAL_PRERENDER_META_HEADERS = new Set([
  NEXT_CACHE_TAGS_HEADER,
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'date',
])

/**
 * Collects normalized pathnames that already have a persisted runtime override
 * under `.next/server/route-cache/<kind>/<sourceHash>/$/...` so startup never
 * indexes a stale build-time seed ahead of an on-demand regenerated response.
 */
function collectPersistedRouteCacheOverrides(serverDir: string): Set<string> {
  const overrides = new Set<string>()
  const routeCacheDir = path.join(serverDir, ROUTE_CACHE_DIRECTORY)
  if (!fs.existsSync(routeCacheDir)) return overrides

  const stack: Array<{ abs: string; rel: string; insideDollar: boolean }> = [
    { abs: routeCacheDir, rel: '', insideDollar: false },
  ]
  while (stack.length > 0) {
    const current = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(current.abs, { withFileTypes: true })
    } catch {
      continue
    }
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      const abs = path.join(current.abs, entry.name)
      if (entry.isDirectory()) {
        if (current.insideDollar) {
          stack.push({
            abs,
            rel: current.rel
              ? `${current.rel}/${entry.name}`
              : `/${entry.name}`,
            insideDollar: true,
          })
        } else if (entry.name === '$') {
          stack.push({ abs, rel: '', insideDollar: true })
        } else {
          stack.push({ abs, rel: '', insideDollar: false })
        }
        continue
      }
      if (!current.insideDollar || !entry.isFile()) continue
      let baseName: string | undefined
      if (entry.name.endsWith('.html')) {
        baseName = entry.name.slice(0, -5)
      } else if (entry.name.endsWith('.body')) {
        baseName = entry.name.slice(0, -5)
      }
      if (baseName === undefined) continue
      const full = current.rel ? `${current.rel}/${baseName}` : `/${baseName}`
      const normalized = full === '/index' ? '/' : full
      overrides.add(normalized)
    }
  }
  return overrides
}

/**
 * Pre-indexes immutable build-time prerendered routes (App Router static pages,
 * Pages Router SSG pages, and force-static App Routes) from
 * `prerender-manifest.json` once at startup so clean GET/HEAD requests can be
 * served via Nitro-style single `fs.readFile` + `writeHead` + `end(Buffer)`.
 */
export function buildProductionStaticRouteIndex(opts: {
  serverDir: string
  prerenderRoutes: Record<
    string,
    {
      initialRevalidateSeconds?: number | false
      initialStatus?: number
      routeType?: string
      response?: string
      dataRoute?: string | null
      allowQuery?: string[]
      initialHeaders?: Record<string, string | string[]>
    }
  >
  generateEtags: boolean
  poweredByHeader: boolean
  interceptionRoutePatterns?: readonly RegExp[]
}): Map<string, StaticRouteMeta> {
  const index = new Map<string, StaticRouteMeta>()
  const persistedOverrides = collectPersistedRouteCacheOverrides(opts.serverDir)

  for (const [pathname, route] of Object.entries(opts.prerenderRoutes)) {
    // Only index immutable build-time static routes (no timed ISR, no error pages).
    if (route.initialRevalidateSeconds !== false) continue
    if (route.initialStatus !== undefined && route.initialStatus !== 200) {
      continue
    }
    if (
      pathname.startsWith('/_') ||
      pathname === '/404' ||
      pathname === '/500'
    ) {
      continue
    }
    // Skip any route that already has a persisted regenerated entry in route-cache.
    if (persistedOverrides.has(pathname)) {
      continue
    }

    const relBase = pathname === '/' ? 'index' : pathname.slice(1)
    const isPagesSsg =
      typeof route.dataRoute === 'string' &&
      route.dataRoute.startsWith('/_next/data/')
    const isAppRoute = route.routeType === 'route'
    const isAppPage = route.routeType === 'page' && !isPagesSsg

    // Never fast-serve incomplete/PPR fallback shells.
    if ((isAppPage || isAppRoute) && route.response !== 'complete') continue

    let fsPath: string
    let metaPath: string
    let isHtmlPage = true
    let includeAppVary = false

    if (isAppRoute) {
      fsPath = path.join(opts.serverDir, 'app', `${relBase}.body`)
      metaPath = path.join(opts.serverDir, 'app', `${relBase}.meta`)
      isHtmlPage = false
      includeAppVary = true
    } else if (isAppPage) {
      fsPath = path.join(opts.serverDir, 'app', `${relBase}.html`)
      metaPath = path.join(opts.serverDir, 'app', `${relBase}.meta`)
      isHtmlPage = true
      includeAppVary = true
    } else {
      // Pages Router SSG static page
      fsPath = path.join(opts.serverDir, 'pages', `${relBase}.html`)
      metaPath = path.join(opts.serverDir, 'pages', `${relBase}.meta`)
      isHtmlPage = true
      includeAppVary = false
    }

    let stat: fs.Stats
    try {
      stat = fs.statSync(fsPath)
    } catch {
      continue
    }
    if (!stat.isFile() || stat.size > MAX_FAST_STATIC_FILE_SIZE) continue

    let metaHeaders: Record<string, string | string[]> | undefined
    let metaStatus: number | undefined
    let hasPersistedMetaOverride = false
    try {
      if (fs.existsSync(metaPath)) {
        const parsedMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
          status?: number
          headers?: Record<string, string | string[]>
          routeCache?: { key?: string }
        }
        metaStatus = parsedMeta.status
        metaHeaders = parsedMeta.headers
        const routeCacheKey = parsedMeta.routeCache?.key
        if (routeCacheKey) {
          const overrideExt = isAppRoute ? '.body' : '.html'
          const overrideFile = path.join(
            opts.serverDir,
            `${routeCacheKey}${overrideExt}`
          )
          if (fs.existsSync(overrideFile)) {
            hasPersistedMetaOverride = true
          }
        }
      }
    } catch {
      continue
    }
    if (hasPersistedMetaOverride) continue
    if (metaStatus !== undefined && metaStatus !== 200) continue

    // Extract cache tags for airtight runtime revalidateTag() invalidation.
    let cacheTags: Set<string> | undefined
    const rawTags =
      metaHeaders?.[NEXT_CACHE_TAGS_HEADER] ??
      route.initialHeaders?.[NEXT_CACHE_TAGS_HEADER]
    if (typeof rawTags === 'string' && rawTags.length > 0) {
      cacheTags = new Set(rawTags.split(','))
    } else if (Array.isArray(rawTags) && rawTags.length > 0) {
      cacheTags = new Set(rawTags)
    }

    // Compute exact Next.js ETag once at startup for HTML pages.
    let etag: string | undefined
    if (isHtmlPage && opts.generateEtags) {
      try {
        const htmlContent = fs.readFileSync(fsPath, 'utf8')
        etag = generateETag(htmlContent)
      } catch {
        continue
      }
    }

    const rawHeaders200: string[] = []
    const rawHeaders304: string[] = []
    const seenLower = new Set<string>()

    const addHeader = (name: string, value: string, includeIn304: boolean) => {
      const lower = name.toLowerCase()
      if (seenLower.has(lower)) return
      seenLower.add(lower)
      rawHeaders200.push(lower, value)
      if (includeIn304) {
        rawHeaders304.push(lower, value)
      }
    }

    const appendVary = (extra: string) => {
      const idx200 = rawHeaders200.indexOf('vary')
      if (idx200 === -1) {
        addHeader('vary', extra, true)
        return
      }
      const existing = rawHeaders200[idx200 + 1]
      const existingTokens = new Set(
        existing.split(',').map((t) => t.trim().toLowerCase())
      )
      const toAdd: string[] = []
      for (const token of extra.split(',')) {
        const trimmed = token.trim()
        if (trimmed && !existingTokens.has(trimmed.toLowerCase())) {
          existingTokens.add(trimmed.toLowerCase())
          toAdd.push(trimmed)
        }
      }
      if (toAdd.length === 0) return
      const merged = `${existing}, ${toAdd.join(', ')}`
      rawHeaders200[idx200 + 1] = merged
      const idx304 = rawHeaders304.indexOf('vary')
      if (idx304 !== -1) {
        rawHeaders304[idx304 + 1] = merged
      }
    }

    if (includeAppVary) {
      const couldBeIntercepted =
        isAppPage &&
        (isInterceptionRouteAppPath(pathname) ||
          Boolean(
            opts.interceptionRoutePatterns?.some((re) => re.test(pathname))
          ))
      addHeader(
        'vary',
        couldBeIntercepted ? APP_ROUTER_INTERCEPTABLE_VARY : APP_ROUTER_VARY,
        true
      )
    }
    addHeader('x-nextjs-cache', 'HIT', true)

    // Copy non-internal prerender metadata headers (e.g. x-nextjs-prerender,
    // x-nextjs-stale-time, content-type for static App Routes).
    const sourceHeaders = metaHeaders ?? route.initialHeaders
    if (sourceHeaders) {
      for (const [key, val] of Object.entries(sourceHeaders)) {
        const lower = key.toLowerCase()
        if (INTERNAL_PRERENDER_META_HEADERS.has(lower)) continue
        if (lower === 'vary') {
          if (typeof val === 'string') {
            appendVary(val)
          } else if (Array.isArray(val)) {
            for (let i = 0; i < val.length; i++) {
              appendVary(val[i])
            }
          }
          continue
        }
        if (typeof val === 'string') {
          addHeader(lower, val, lower === 'cache-control' || lower === 'etag')
        } else if (Array.isArray(val)) {
          for (let i = 0; i < val.length; i++) {
            rawHeaders200.push(lower, val[i])
          }
          seenLower.add(lower)
        }
      }
    }

    if (isHtmlPage && opts.poweredByHeader) {
      addHeader('x-powered-by', 'Next.js', false)
    }
    addHeader('cache-control', STATIC_CACHE_CONTROL, true)
    if (etag) {
      addHeader('etag', etag, true)
    }
    if (isHtmlPage) {
      addHeader('content-type', 'text/html; charset=utf-8', false)
    }
    rawHeaders200.push('content-length', String(stat.size))

    index.set(pathname, {
      pathname,
      fsPath,
      size: stat.size,
      etag,
      cacheTags,
      rawHeaders200,
      rawHeaders304,
    })
  }

  return index
}

export function canServeStaticRouteFast(req: IncomingMessage): boolean {
  const method = req.method
  if (method !== 'GET' && method !== 'HEAD') return false
  const headers = req.headers
  if (
    headers['rsc'] !== undefined ||
    headers['next-action'] !== undefined ||
    headers['next-router-prefetch'] !== undefined ||
    headers['next-router-segment-prefetch'] !== undefined ||
    headers['next-router-state-tree'] !== undefined ||
    headers['next-url'] !== undefined ||
    headers['x-nextjs-data'] !== undefined ||
    headers['x-prerender-revalidate'] !== undefined ||
    headers['x-next-revalidated-tags'] !== undefined ||
    headers['x-middleware-subrequest'] !== undefined ||
    headers['range'] !== undefined ||
    headers['if-match'] !== undefined ||
    headers['if-unmodified-since'] !== undefined
  ) {
    return false
  }
  const contentType = headers['content-type']
  if (
    typeof contentType === 'string' &&
    contentType.startsWith('multipart/form-data')
  ) {
    return false
  }
  const cookie = headers.cookie
  if (
    typeof cookie === 'string' &&
    (cookie.includes('__prerender_bypass') ||
      cookie.includes('__next_preview_data'))
  ) {
    return false
  }
  return true
}

function applyRawHeadersToRes(
  res: ServerResponse,
  rawHeaders: string[],
  overrideContentLength?: number
): void {
  const existingNames = res.getHeaderNames()
  const preexisting =
    existingNames.length > 0 ? new Set(existingNames) : undefined
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]
    if (preexisting?.has(name)) continue
    const value =
      overrideContentLength !== undefined && name === 'content-length'
        ? String(overrideContentLength)
        : rawHeaders[i + 1]
    if (res.hasHeader(name)) {
      res.appendHeader(name, value)
    } else {
      res.setHeader(name, value)
    }
  }
}

export function serveStaticRouteFast(
  req: IncomingMessage,
  res: ServerResponse,
  route: StaticRouteMeta,
  opts?: {
    hasCompression?: boolean
    onErrorFallback?: () => Promise<unknown>
  }
): Promise<void> {
  const headers = req.headers
  const hasCompression = Boolean(opts?.hasCompression)

  // Conditional 304 Not Modified via If-None-Match (zero disk I/O)
  if (route.etag) {
    const cc = headers['cache-control']
    const ifNoneMatch = headers['if-none-match']
    if (
      typeof ifNoneMatch === 'string' &&
      !(typeof cc === 'string' && cc.includes('no-cache')) &&
      matchesIfNoneMatch(ifNoneMatch, route.etag)
    ) {
      if (hasCompression || res.getHeaderNames().length > 0) {
        applyRawHeadersToRes(res, route.rawHeaders304)
        res.statusCode = 304
        res.end()
      } else {
        res.writeHead(304, route.rawHeaders304)
        res.end()
      }
      return RESOLVED_VOID
    }
  }

  // HEAD request (zero disk I/O)
  if (req.method === 'HEAD') {
    if (hasCompression || res.getHeaderNames().length > 0) {
      applyRawHeadersToRes(res, route.rawHeaders200)
      res.statusCode = 200
      res.end()
    } else {
      res.writeHead(200, route.rawHeaders200)
      res.end()
    }
    return RESOLVED_VOID
  }

  // GET request: single fs.readFile + single writeHead + end(Buffer)
  return new Promise<void>((resolve, reject) => {
    fs.readFile(route.fsPath, (err, data) => {
      if (err) {
        if (opts?.onErrorFallback) {
          opts.onErrorFallback().then(
            () => resolve(),
            (fallbackErr) => reject(fallbackErr)
          )
        } else {
          reject(err)
        }
        return
      }
      if (res.destroyed || res.writableEnded) {
        resolve()
        return
      }
      if (hasCompression || res.getHeaderNames().length > 0) {
        applyRawHeadersToRes(res, route.rawHeaders200, data.byteLength)
        res.statusCode = 200
        res.end(data)
        resolve()
        return
      }
      if (data.byteLength === route.size) {
        res.writeHead(200, route.rawHeaders200)
      } else {
        const updated = route.rawHeaders200.slice()
        updated[updated.length - 1] = String(data.byteLength)
        res.writeHead(200, updated)
      }
      res.end(data)
      resolve()
    })
  })
}
