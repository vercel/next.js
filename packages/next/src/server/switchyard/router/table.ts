import fs from 'fs'
import http from 'http'
import path from 'path'
import setupDebug from 'next/dist/compiled/debug'
import type { NextConfigComplete, NextConfigRuntime } from '../../config-shared'
import {
  getRouterFolders,
  lookupRouteDefinition,
  type BuildOutput,
} from '../../lib/router-utils/read-build-output'
import { INSTRUMENTATION_HOOK_FILENAME } from '../../../lib/constants'
import { INTERNAL_HEADERS } from '../../lib/server-ipc/utils'
import { RouteKind } from '../../route-kind'
import { getSegmentParam } from '../../../shared/lib/router/utils/get-segment-param'
import { INTERCEPTION_ROUTE_MARKERS } from '../../../shared/lib/router/utils/interception-routes'
import type { StaticAssetMeta } from '../../serve-static'
import { buildFiles } from '../files'
import type {
  Table,
  Route,
  Segment,
  Folder,
  Enabled,
} from '../contracts/table.generated'

const debug = setupDebug('next:switchyard')

/**
 * The route table Node sends Switchyard (src/server/switchyard/router). It
 * tells Switchyard which requests it may answer with a build file or send
 * straight to a route.go worker. Switchyard does so only when Node would have
 * sent the same file, or passed the request to that worker unchanged;
 * everything else still goes to Node.
 *
 * An app gets an empty table (a `reason`) when anything Node runs before
 * matching a route could apply: proxy.ts or proxy.go, `next.config` headers,
 * redirects or rewrites, i18n, or an instrumentation hook, whose tracing
 * direct requests would skip.
 */
export type SwitchyardRouteTable = Table

export type SwitchyardRouteTableInput = Readonly<{
  goRoutes: boolean
  basePath: string
  hasI18n: boolean
  trailingSlash: boolean
  compress: boolean
  useFileSystemPublicRoutes: boolean
  hasMiddleware: boolean
  hasInstrumentation: boolean
  /** NEXT_PRIVATE_TEST_HEADERS: Node keeps internal headers then. */
  keepsInternalHeaders: boolean
  headers: readonly unknown[]
  onMatchHeaders: ReadonlyArray<{
    source: string
    has?: ReadonlyArray<{ type: string; key?: string }>
  }>
  redirects: ReadonlyArray<{ internal?: boolean }>
  beforeFilesRewrites: readonly unknown[]
  afterFilesRewrites: readonly unknown[]
  /** Files Switchyard answers, by request path with basePath. */
  files: readonly Folder[]
  /** Paths without basePath, as the router's file lookup keeps them. */
  publicFiles: Iterable<string>
  appFiles: Iterable<string>
  pageFiles: Iterable<string>
  /** Dynamic routes in the router's order. */
  dynamicRoutes: ReadonlyArray<{ page: string; dataRouteRegex?: string }>
  /** The app route registered for a pathname, as the router knows it. */
  appRoute: (pathname: string) => { kind: RouteKind; page: string } | undefined
  internalHeaders: readonly string[]
  maxHeaderBytes: number
}>

export function buildSwitchyardRouteTable(
  input: SwitchyardRouteTableInput
): SwitchyardRouteTable {
  const reason = ineligibleReason(input)
  if (reason) return { reason }

  // Headers added when a rule matches (a deploymentId adds two). Their
  // sources carry no basePath, and Node matches them against the full path.
  // One that only applies under /_next/data/ never meets a file or a direct
  // request (an app whose basePath starts with _next gets no direct routes);
  // one that depends on a request header sends requests with that header to
  // Node.
  const nodeRequestHeaders = new Set<string>()
  for (const rule of input.onMatchHeaders) {
    if (rule.source.startsWith('/_next/data/')) continue
    const header = rule.has?.find((condition) => condition.type === 'header')
    if (!header?.key) {
      return { reason: 'headers' }
    }
    nodeRequestHeaders.add(header.key.toLowerCase())
  }

  const workers = workerRoutes(input)
  if ('reason' in workers) {
    if (input.files.length === 0) return workers
    debug('route.go requests go to Node (%s)', workers.reason)
  }
  const routes =
    'reason' in workers ? { nodeExact: [], goExact: {}, dynamic: [] } : workers

  return {
    basePath: input.basePath,
    maxHeaderBytes: input.maxHeaderBytes,
    compress: input.compress,
    files: input.files,
    // Next.js's own files that aren't in `files`, and the legacy static/
    // folder, whose contents the table doesn't list.
    nodePrefixes: ['/_next/', '/static/'],
    nodeRequestHeaders: [...nodeRequestHeaders],
    ...routes,
    direct: {
      stripRequestHeaders: [...input.internalHeaders],
      stripRequestHeaderPrefixes: ['x-next-internal-'],
    },
  }
}

function workerRoutes(
  input: SwitchyardRouteTableInput
):
  | Exclude<Table, Enabled>
  | Pick<Enabled, 'nodeExact' | 'goExact' | 'dynamic'> {
  if (!input.goRoutes) return { reason: 'experimental.goRoutes is off' }
  const nodeExact = new Set<string>([...input.publicFiles, ...input.pageFiles])
  const goExact: Record<string, string> = {}
  for (const pathname of input.appFiles) {
    const route = input.appRoute(pathname)
    if (route?.kind === RouteKind.APP_ROUTE_GO) goExact[pathname] = route.page
    else nodeExact.add(pathname)
  }

  const dynamic: Route[] = []
  for (const route of input.dynamicRoutes) {
    // Pages data routes only match /_next/data/..., which always goes to Node.
    if (route.dataRouteRegex) continue
    const pattern = patternOf(route.page)
    // Leaving one route out would change which route matches first, so a
    // pattern Switchyard can't match sends the whole app to Node, static
    // route.go routes included.
    if (!pattern) {
      return {
        reason: `unsupported route pattern ${route.page}`,
      }
    }
    const app = input.appRoute(route.page)
    dynamic.push(
      app?.kind === RouteKind.APP_ROUTE_GO
        ? { path: pattern, go: app.page }
        : { path: pattern }
    )
  }

  if (Object.keys(goExact).length === 0 && !dynamic.some((route) => route.go)) {
    return { reason: 'no route.go routes' }
  }

  return { nodeExact: [...nodeExact].sort(), goExact, dynamic }
}

function ineligibleReason(
  input: SwitchyardRouteTableInput
): string | undefined {
  if (input.hasMiddleware) return 'proxy'
  if (input.hasInstrumentation) return 'instrumentation'
  if (input.hasI18n) return 'i18n'
  if (input.keepsInternalHeaders) return 'NEXT_PRIVATE_TEST_HEADERS'
  if (!input.useFileSystemPublicRoutes) return 'useFileSystemPublicRoutes'
  if (input.headers.length) return 'headers'
  if (input.beforeFilesRewrites.length || input.afterFilesRewrites.length) {
    return 'rewrites'
  }
  // With trailingSlash: false, Next adds its own redirects that remove a
  // trailing slash; Switchyard sends every path ending in "/" to Node.
  if (input.trailingSlash) return 'trailingSlash'
  if (input.redirects.some((redirect) => !redirect.internal)) {
    return 'redirects'
  }
  // Next.js's config accepts any basePath that starts with "/" and doesn't
  // end with one. Direct routes are kept to a conservative set of them:
  // segments that are not empty, "." or "..", with only letters, digits,
  // "-", ".", "_" and "~", and a first segment other than _next. Node
  // redirects every path under "/a//b"; under "/_next/data/shop" (in any
  // letter case) it adds a deploymentId's header through a rule that the
  // table above leaves out.
  if (input.basePath) {
    const segments = input.basePath.slice(1).split('/')
    if (
      segments[0].toLowerCase() === '_next' ||
      segments.some(
        (segment) =>
          segment === '.' || segment === '..' || !PLAIN_SEGMENT.test(segment)
      )
    ) {
      return `unsupported basePath ${input.basePath}`
    }
  }
  return undefined
}

// Unreserved characters only, the set `plain` in Switchyard's
// router/node_server.go accepts in a request path.
const PLAIN_SEGMENT = /^[A-Za-z0-9\-._~]+$/

/**
 * Turns a route's page path into a segment list, or undefined when a segment
 * isn't one of the forms Switchyard can match exactly as Node does. Segments
 * are read with getSegmentParam, the parser the router itself uses.
 */
export function patternOf(page: string): Segment[] | undefined {
  if (page === '/') return []
  const segments = page.split('/').slice(1)
  const pattern: Segment[] = []
  for (const [i, segment] of segments.entries()) {
    // Interception markers ("(..)photo", "(.)[id]") come with rewrites of
    // their own. getSegmentParam strips the marker before reading the
    // parameter, and loses it for "(.)[[...x]]", so check first.
    if (
      INTERCEPTION_ROUTE_MARKERS.some((marker) => segment.startsWith(marker))
    ) {
      return undefined
    }
    const param = getSegmentParam(segment)
    if (!param) {
      // A literal segment. Brackets getSegmentParam didn't read as a
      // parameter ("a[b]") are a form Switchyard doesn't match.
      if (segment === '' || /[[\]]/.test(segment)) return undefined
      pattern.push(segment)
      continue
    }
    // getSegmentParam reads "[a][b]" as one parameter named "a][b", and "[]"
    // as a parameter with an empty name; the router reads the first as
    // parameter a followed by the literal "[b]", and the second as the
    // literal "[]".
    if (!param.paramName || /[[\]]/.test(param.paramName)) return undefined
    if (param.paramType === 'dynamic') {
      pattern.push({ param: param.paramName })
    } else if (
      param.paramType === 'catchall' ||
      param.paramType === 'optional-catchall'
    ) {
      // A catch-all can only end a pattern.
      if (i !== segments.length - 1) return undefined
      pattern.push({
        rest: param.paramName,
        min: param.paramType === 'catchall' ? 1 : 0,
      })
    } else {
      return undefined
    }
  }
  return pattern
}

export type SwitchyardBuildOutput = Pick<
  BuildOutput,
  | 'proxyMatchers'
  | 'customRoutes'
  | 'publicFolderItems'
  | 'appFiles'
  | 'pageFiles'
  | 'dynamicRoutes'
  | 'routeDefinitions'
>

/** What collectSwitchyardRouteTable reads from the app's config. */
export type SwitchyardConfig = Pick<
  NextConfigComplete | NextConfigRuntime,
  | 'distDir'
  | 'deploymentId'
  | 'basePath'
  | 'i18n'
  | 'trailingSlash'
  | 'compress'
  | 'useFileSystemPublicRoutes'
> & {
  experimental: Pick<
    NextConfigRuntime['experimental'],
    'goRoutes' | 'requestInsights'
  >
}

function fileFolders(
  dir: string,
  config: SwitchyardConfig,
  index: ReadonlyMap<string, StaticAssetMeta> | undefined
): Folder[] {
  // Request Insights records each asset in Node.
  if (!index || config.experimental.requestInsights) return []
  // The Turbopack test harness checks the deployment ID in an asset's query.
  // Leave that check to Node. Outside the harness the query is ignored.
  if (
    process.env.__NEXT_TEST_MODE &&
    process.env.IS_TURBOPACK_TEST &&
    config.deploymentId
  ) {
    return []
  }
  return buildFiles(
    config,
    getRouterFolders(dir, config).nextStaticFolderPath,
    index
  )
}

export function collectSwitchyardRouteTable(
  opts: Readonly<{
    dir: string
    config: SwitchyardConfig
    build: SwitchyardBuildOutput
    /** The files the Node server answers without looking them up on disk. */
    staticAssetIndex: ReadonlyMap<string, StaticAssetMeta> | undefined
  }>
): SwitchyardRouteTable {
  const { config, build } = opts
  const { customRoutes } = build
  const serverDir = path.join(opts.dir, config.distDir, 'server')
  return buildSwitchyardRouteTable({
    goRoutes: Boolean(config.experimental.goRoutes),
    basePath: config.basePath,
    hasI18n: Boolean(config.i18n),
    trailingSlash: Boolean(config.trailingSlash),
    compress: config.compress !== false,
    useFileSystemPublicRoutes: config.useFileSystemPublicRoutes !== false,
    hasMiddleware: build.proxyMatchers !== undefined,
    hasInstrumentation: fs.existsSync(
      path.join(serverDir, `${INSTRUMENTATION_HOOK_FILENAME}.js`)
    ),
    keepsInternalHeaders: Boolean(process.env.NEXT_PRIVATE_TEST_HEADERS),
    headers: customRoutes.headers,
    onMatchHeaders: customRoutes.onMatchHeaders,
    redirects: customRoutes.redirects,
    beforeFilesRewrites: customRoutes.rewrites.beforeFiles,
    afterFilesRewrites: customRoutes.rewrites.afterFiles,
    files: fileFolders(opts.dir, config, opts.staticAssetIndex),
    publicFiles: build.publicFolderItems,
    appFiles: build.appFiles,
    pageFiles: build.pageFiles,
    dynamicRoutes: build.dynamicRoutes,
    appRoute: (pathname) =>
      lookupRouteDefinition(
        build.routeDefinitions,
        'appFile',
        pathname,
        undefined
      ),
    internalHeaders: INTERNAL_HEADERS,
    maxHeaderBytes: http.maxHeaderSize,
  })
}
