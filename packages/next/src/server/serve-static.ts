import fs from 'node:fs'
import path from 'node:path'
import { type IncomingMessage, ServerResponse } from 'node:http'
import fresh from 'next/dist/compiled/fresh'
import send from 'next/dist/compiled/send'
import { encodeURIPath } from '../shared/lib/encode-uri-path'
import { normalizePagePath } from '../shared/lib/page-path/normalize-page-path'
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

export interface ServeStaticOptions {
  acceptRanges?: boolean
  cacheControl?: boolean
  dotfiles?: 'allow' | 'deny' | 'ignore'
  end?: number
  etag?: boolean
  extensions?: string[] | string | boolean
  index?: string[] | string | boolean
  lastModified?: boolean
  maxAge?: string | number
  root?: string
  start?: number
}

export function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  opts?: ServeStaticOptions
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
  size: number
  mtimeMs: number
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
  const rawHeaders304: string[] = [
    'accept-ranges',
    'bytes',
    'cache-control',
    meta.cacheControl,
  ]
  if (meta.serviceWorkerAllowed) {
    rawHeaders304.push('service-worker-allowed', meta.serviceWorkerAllowed)
  }
  rawHeaders304.push('last-modified', meta.lastModified)
  if (meta.etag) {
    rawHeaders304.push('etag', meta.etag)
  }
  const rawHeaders200 = [
    ...rawHeaders304,
    'content-type',
    meta.contentType,
    'content-length',
    String(meta.size),
  ]
  return { rawHeaders200, rawHeaders304 }
}

function generateWeakETag(size: number, mtimeMs: number) {
  return `W/"${size.toString(16)}-${mtimeMs.toString(16)}"`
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
  asset.lastModified = stat.mtime.toUTCString()
  asset.etag = asset.generateEtags
    ? generateWeakETag(stat.size, mtimeMs)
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

// The filesystem checker also lists files reached through directory symlinks.
// Keep them on the normal resolver, checking each parent only once at startup.
function indexStaticFiles(
  index: Map<string, StaticAssetMeta>,
  root: string,
  files: readonly string[],
  isNextStatic: boolean,
  config: { generateEtags: boolean; basePath: string }
) {
  const normalizedRoot = path.resolve(root)
  const directories = new Map([[normalizedRoot, true]])
  function isRegularDirectory(directory: string): boolean {
    const known = directories.get(directory)
    if (known !== undefined) return known
    const parent = path.dirname(directory)
    const regular =
      parent !== directory &&
      isRegularDirectory(parent) &&
      fs.lstatSync(directory).isDirectory()
    directories.set(directory, regular)
    return regular
  }

  for (const file of files) {
    const relativePath = normalizePathSep(file)
    if (relativePath.includes('/.')) continue
    const itemPath = encodeURIPath(relativePath)
    const pathname = isNextStatic ? `/_next/static${itemPath}` : itemPath
    if (index.has(pathname)) continue

    const fsPath = path.join(normalizedRoot, file)
    let stat: fs.Stats
    try {
      if (!isRegularDirectory(path.dirname(fsPath))) continue
      stat = fs.lstatSync(fsPath)
    } catch {
      continue
    }
    if (!stat.isFile()) continue

    const isServiceWorker =
      isNextStatic && itemPath.startsWith('/service-worker/')
    const mtimeMs = stat.mtime.getTime()
    const metadata = {
      fsPath,
      size: stat.size,
      mtimeMs,
      lastModified: stat.mtime.toUTCString(),
      etag: config.generateEtags
        ? generateWeakETag(stat.size, mtimeMs)
        : undefined,
      contentType: lookupContentTypeWithCharset(fsPath),
      cacheControl: isServiceWorker
        ? 'public, max-age=0, must-revalidate'
        : isNextStatic
          ? 'public, max-age=31536000, immutable'
          : 'public, max-age=0',
      serviceWorkerAllowed: isServiceWorker
        ? config.basePath || '/'
        : undefined,
      isImmutable: isNextStatic && !isServiceWorker,
      generateEtags: config.generateEtags,
    }
    index.set(pathname, {
      ...metadata,
      ...buildStaticAssetRawHeaders(metadata),
    })
  }
}

export function buildProductionStaticAssetIndex(opts: {
  publicDir: string
  publicFiles: readonly string[]
  nextStaticDir: string
  nextStaticFiles: readonly string[]
  generateEtags: boolean
  basePath: string
}) {
  const index = new Map<string, StaticAssetMeta>()
  // The first match wins, as in the filesystem resolver.
  indexStaticFiles(index, opts.nextStaticDir, opts.nextStaticFiles, true, opts)
  indexStaticFiles(index, opts.publicDir, opts.publicFiles, false, opts)
  return index
}

const RESOLVED_VOID = Promise.resolve()

type StaticFile = StaticAssetMeta | StaticRouteMeta

interface StaticFileOptions {
  hasCompression?: boolean
  beforeDeliver?: () => void
  onErrorFallback?: () => Promise<unknown>
  preserveExistingHeaders?: boolean
}

function canServeFullFile(req: IncomingMessage): boolean {
  const { method, headers } = req
  return (
    (method === 'GET' || method === 'HEAD') &&
    headers.range === undefined &&
    headers['if-match'] === undefined &&
    headers['if-unmodified-since'] === undefined
  )
}

function isNotModified(req: IncomingMessage, file: StaticFile): boolean {
  const headers = req.headers
  if (!headers['if-none-match'] && !headers['if-modified-since']) return false

  // `send` checks both validators, even for assets without a generated ETag.
  // `sendRenderResult` checks only a generated ETag, never the HTML file mtime.
  if ('lastModified' in file) {
    return fresh(headers, {
      etag: file.etag,
      'last-modified': file.lastModified,
    })
  }
  return !!file.etag && fresh(headers, { etag: file.etag })
}

function finishStaticResponse(
  res: ServerResponse,
  file: StaticFile,
  status: 200 | 304,
  opts?: StaticFileOptions,
  body?: Buffer
): void {
  if (res.destroyed || res.writableEnded) return
  opts?.beforeDeliver?.()

  let headers = status === 304 ? file.rawHeaders304 : file.rawHeaders200
  if (body && body.byteLength !== file.size) {
    // Both indexes put Content-Length last. Never mutate the shared headers.
    headers = headers.slice()
    headers[headers.length - 1] = String(body.byteLength)
  }

  const existingNames = res.getHeaderNames()
  if (
    !opts?.hasCompression &&
    !opts?.preserveExistingHeaders &&
    res.writeHead === ServerResponse.prototype.writeHead &&
    existingNames.length === 0
  ) {
    res.writeHead(status, headers)
  } else {
    // Wrappers such as compression read headers via getHeader(). Keep preset
    // values, but append cookies and Vary values individually.
    res.statusCode = status
    for (let i = 0; i < headers.length; i += 2) {
      const name = headers[i]
      if (
        name !== 'set-cookie' &&
        name !== 'vary' &&
        existingNames.includes(name)
      ) {
        continue
      }
      res.appendHeader(name, headers[i + 1])
    }
  }
  res.end(body)
}

async function handleStaticFileError(
  error: Error,
  opts?: StaticFileOptions
): Promise<void> {
  if (!opts?.onErrorFallback) throw error
  await opts.onErrorFallback()
}

function sendStaticFile(
  req: IncomingMessage,
  res: ServerResponse,
  file: StaticFile,
  opts?: StaticFileOptions
): Promise<void> {
  const notModified = isNotModified(req, file)
  if (notModified || req.method === 'HEAD') {
    finishStaticResponse(res, file, notModified ? 304 : 200, opts)
    return RESOLVED_VOID
  }

  // Leave the response untouched (including compression) until the read
  // succeeds, since the fallback can re-enter the normal request handler.
  return new Promise<void>((resolve, reject) => {
    fs.readFile(file.fsPath, (error, body) => {
      if (error) {
        resolve(handleStaticFileError(error, opts))
        return
      }
      try {
        finishStaticResponse(res, file, 200, opts, body)
        resolve()
      } catch (deliveryError) {
        reject(deliveryError)
      }
    })
  })
}

export function serveStaticAssetFast(
  req: IncomingMessage,
  res: ServerResponse,
  asset: StaticAssetMeta,
  opts?: StaticFileOptions
): false | Promise<void> {
  if (!canServeFullFile(req) || asset.size > MAX_FAST_STATIC_FILE_SIZE) {
    return false
  }
  if (
    opts?.preserveExistingHeaders &&
    (res.hasHeader('etag') || res.hasHeader('last-modified'))
  ) {
    return false
  }

  // Immutable /_next/static/* build assets never change after startup.
  if (asset.isImmutable) {
    return sendStaticFile(req, res, asset, opts)
  }

  // Refresh mutable public and service worker assets before evaluating even
  // HEAD or conditional requests. Replaced files may need streaming instead.
  return new Promise<void>((resolve, reject) => {
    fs.lstat(asset.fsPath, (error, stat) => {
      if (error || !stat.isFile() || stat.size > MAX_FAST_STATIC_FILE_SIZE) {
        resolve(
          handleStaticFileError(
            error ?? new Error('Static asset is no longer eligible'),
            opts
          )
        )
        return
      }
      if (res.destroyed || res.writableEnded) {
        resolve()
        return
      }
      try {
        refreshMutableAssetFromStat(asset, stat)
        resolve(sendStaticFile(req, res, asset, opts))
      } catch (deliveryError) {
        reject(deliveryError)
      }
    })
  })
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

interface PersistedRouteCacheEntry {
  primaryPath: string
  routeCacheKey: string
}

/**
 * Checks whether a persisted entry at `scopedPrimaryPath` represents a runtime
 * override rather than an unmodified build seed promoted by
 * `FileSystemCache.promoteSeed()` on a read-only hit. Fails closed on missing
 * or unreadable metadata, size mismatches, or differing payload bytes.
 */
function isPersistedRouteCacheOverride(
  scopedPrimaryPath: string,
  expectedRouteCacheKey: string,
  extension: '.html' | '.body',
  seedStat: fs.Stats,
  getSeedContent: () => Buffer
): boolean {
  try {
    // Most routes have no scoped entry on a cold start.
    const scopedStat = fs.statSync(scopedPrimaryPath, { throwIfNoEntry: false })
    if (!scopedStat) return false
    if (!scopedStat.isFile() || scopedStat.size !== seedStat.size) return true
  } catch {
    return true
  }

  // `FileSystemCache.promoteSeed()` preserves `meta.routeCache` (without
  // `cacheControl`) when copying a build seed into `route-cache`, whereas
  // `FileSystemCache.set()` omits `routeCache` on every runtime write.
  const scopedMetaPath = scopedPrimaryPath.slice(0, -extension.length) + '.meta'
  let scopedMeta: {
    routeCache?: { key?: string }
    cacheControl?: unknown
  } | null
  try {
    scopedMeta = JSON.parse(fs.readFileSync(scopedMetaPath, 'utf8'))
  } catch {
    return true
  }
  if (
    !scopedMeta ||
    typeof scopedMeta !== 'object' ||
    scopedMeta.routeCache?.key !== expectedRouteCacheKey ||
    scopedMeta.cacheControl !== undefined
  ) {
    return true
  }

  try {
    return !getSeedContent().equals(fs.readFileSync(scopedPrimaryPath))
  } catch {
    return true
  }
}

/**
 * Lazily indexes persisted files under
 * `.next/server/route-cache/<kind>/<sourceHash>/$/...` by `<kind>:<normalizedPath>`
 * for build artifacts whose `.meta` omits `routeCache.key`.
 */
function collectPersistedRouteCacheEntries(
  serverDir: string
): Map<string, PersistedRouteCacheEntry[]> {
  const entriesByRoute = new Map<string, PersistedRouteCacheEntry[]>()
  const routeCacheDir = path.join(serverDir, ROUTE_CACHE_DIRECTORY)
  if (!fs.existsSync(routeCacheDir)) return entriesByRoute

  const stack: Array<{
    abs: string
    kind: string
    sourceHash: string
    rel: string
    insideDollar: boolean
  }> = [
    {
      abs: routeCacheDir,
      kind: '',
      sourceHash: '',
      rel: '',
      insideDollar: false,
    },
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
            kind: current.kind,
            sourceHash: current.sourceHash,
            rel: current.rel
              ? `${current.rel}/${entry.name}`
              : `/${entry.name}`,
            insideDollar: true,
          })
        } else if (!current.kind) {
          stack.push({
            abs,
            kind: entry.name,
            sourceHash: '',
            rel: '',
            insideDollar: false,
          })
        } else if (!current.sourceHash) {
          stack.push({
            abs,
            kind: current.kind,
            sourceHash: entry.name,
            rel: '',
            insideDollar: false,
          })
        } else if (entry.name === '$') {
          stack.push({
            abs,
            kind: current.kind,
            sourceHash: current.sourceHash,
            rel: '',
            insideDollar: true,
          })
        }
        continue
      }
      if (!current.insideDollar || !entry.isFile()) continue
      if (!entry.name.endsWith('.html') && !entry.name.endsWith('.body'))
        continue
      const baseName = entry.name.slice(0, -5)
      const full = current.rel ? `${current.rel}/${baseName}` : `/${baseName}`
      const mapKey = `${current.kind}:${full}`
      const routeCacheKey = `/${ROUTE_CACHE_DIRECTORY}/${current.kind}/${current.sourceHash}/$${full}`
      let list = entriesByRoute.get(mapKey)
      if (!list) {
        list = []
        entriesByRoute.set(mapKey, list)
      }
      list.push({ primaryPath: abs, routeCacheKey })
    }
  }
  return entriesByRoute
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
  let persistedEntriesByRoute:
    | Map<string, PersistedRouteCacheEntry[]>
    | undefined

  for (const [pathname, route] of Object.entries(opts.prerenderRoutes)) {
    // Only index immutable build-time static routes (no timed ISR, no error pages).
    if (route.initialRevalidateSeconds !== false) continue
    if (route.initialStatus !== undefined && route.initialStatus !== 200) {
      continue
    }
    if (
      pathname.startsWith('/_') ||
      pathname.includes('%') ||
      pathname === '/404' ||
      pathname === '/500'
    ) {
      continue
    }

    const isPagesSsg =
      typeof route.dataRoute === 'string' &&
      route.dataRoute.startsWith('/_next/data/')
    const isAppRoute = route.routeType === 'route'
    const isAppPage = route.routeType === 'page' && !isPagesSsg

    // Never fast-serve incomplete/PPR fallback shells.
    if ((isAppPage || isAppRoute) && route.response !== 'complete') continue

    const isHtmlPage = !isAppRoute
    const isAppRouter = isAppPage || isAppRoute
    const routeKind = isAppRoute
      ? 'APP_ROUTE'
      : isAppPage
        ? 'APP_PAGE'
        : 'PAGES'
    const extension = isHtmlPage ? '.html' : '.body'
    let normalizedPath: string
    let fsPath: string
    let stat: fs.Stats
    let metaHeaders: Record<string, string | string[]> | undefined
    let metaStatus: number | undefined
    let routeCacheKey: string | undefined
    try {
      // Export and the scoped cache both escape a literal leading /index.
      // Use the same disk path for both lookups, but index by the public URL.
      normalizedPath = normalizePagePath(pathname)
      const basePath = path.join(
        opts.serverDir,
        isAppRouter ? 'app' : 'pages',
        normalizedPath
      )
      fsPath = basePath + extension
      stat = fs.statSync(fsPath)
      if (!stat.isFile() || stat.size > MAX_FAST_STATIC_FILE_SIZE) continue

      const metaPath = basePath + '.meta'
      if (fs.existsSync(metaPath)) {
        const parsedMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
          status?: number
          headers?: Record<string, string | string[]>
          routeCache?: { key?: string }
        }
        metaStatus = parsedMeta.status
        metaHeaders = parsedMeta.headers
        routeCacheKey = parsedMeta.routeCache?.key
      }
    } catch {
      continue
    }
    if (metaStatus !== undefined && metaStatus !== 200) continue

    let seedBuffer: Buffer | undefined
    const getSeedContent = () => {
      if (seedBuffer === undefined) {
        seedBuffer = fs.readFileSync(fsPath)
      }
      return seedBuffer
    }

    // Skip routes with a persisted runtime override in route-cache, while
    // keeping unmodified build seeds promoted by read-only FileSystemCache hits.
    if (routeCacheKey) {
      if (
        isPersistedRouteCacheOverride(
          path.join(opts.serverDir, routeCacheKey + extension),
          routeCacheKey,
          extension,
          stat,
          getSeedContent
        )
      ) {
        continue
      }
    } else {
      persistedEntriesByRoute ??= collectPersistedRouteCacheEntries(
        opts.serverDir
      )
      const matchingEntries = persistedEntriesByRoute.get(
        `${routeKind}:${normalizedPath}`
      )
      if (
        matchingEntries?.some(
          (entry) =>
            entry.primaryPath.endsWith(extension) &&
            isPersistedRouteCacheOverride(
              entry.primaryPath,
              entry.routeCacheKey,
              extension,
              stat,
              getSeedContent
            )
        )
      ) {
        continue
      }
    }

    // Untagged entries are evicted on any tag revalidation.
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
        etag = generateETag(getSeedContent().toString('utf8'))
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
      const varyIndex = rawHeaders200.indexOf('vary')
      if (varyIndex === -1) {
        addHeader('vary', extra, true)
        return
      }
      const existing = rawHeaders200[varyIndex + 1]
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
      rawHeaders200[varyIndex + 1] = merged
      const notModifiedVaryIndex = rawHeaders304.indexOf('vary')
      if (notModifiedVaryIndex !== -1) {
        rawHeaders304[notModifiedVaryIndex + 1] = merged
      }
    }

    if (isAppRouter) {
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
      for (const [key, value] of Object.entries(sourceHeaders)) {
        const lower = key.toLowerCase()
        if (INTERNAL_PRERENDER_META_HEADERS.has(lower)) continue
        if (lower === 'vary') {
          if (typeof value === 'string') {
            appendVary(value)
          } else if (Array.isArray(value)) {
            for (let i = 0; i < value.length; i++) {
              appendVary(value[i])
            }
          }
          continue
        }
        if (typeof value === 'string') {
          addHeader(lower, value, lower === 'cache-control' || lower === 'etag')
        } else if (Array.isArray(value)) {
          if (seenLower.has(lower)) continue
          const includeIn304 = lower === 'cache-control' || lower === 'etag'
          for (let i = 0; i < value.length; i++) {
            rawHeaders200.push(lower, value[i])
            if (includeIn304) {
              rawHeaders304.push(lower, value[i])
            }
          }
          seenLower.add(lower)
        }
      }
    }

    if (isHtmlPage && opts.poweredByHeader) {
      addHeader('x-powered-by', 'Next.js', true)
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
  if (!canServeFullFile(req)) return false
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
    headers['x-middleware-subrequest'] !== undefined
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
  const cookie: unknown = headers.cookie
  if (typeof cookie === 'string') {
    if (
      cookie.includes('__prerender_bypass') ||
      cookie.includes('__next_preview_data')
    ) {
      return false
    }
  } else if (Array.isArray(cookie)) {
    for (let i = 0; i < cookie.length; i++) {
      const entry = cookie[i]
      if (
        typeof entry === 'string' &&
        (entry.includes('__prerender_bypass') ||
          entry.includes('__next_preview_data'))
      ) {
        return false
      }
    }
  }
  return true
}

export function serveStaticRouteFast(
  req: IncomingMessage,
  res: ServerResponse,
  route: StaticRouteMeta,
  opts?: Omit<StaticFileOptions, 'preserveExistingHeaders'>
): Promise<void> {
  return sendStaticFile(req, res, route, opts)
}
