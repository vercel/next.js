/**
 * How the dev server last rendered each path, as the route table of
 * `next build` would name it. Exposed through the MCP server's
 * `get_route_info` tool.
 *
 * With Cache Components, dev validation records it:
 *
 * - `static`: the whole page is in the static shell.
 * - `partial-prerender`: a static shell with content that streams in at
 *   request time.
 * - `dynamic`: no static shell at all, on a page that allows it with
 *   `export const instant = false`.
 *
 * A path has an entry once dev validation had a render of it to work from:
 * there is none after a request that bypassed caches, was superseded, errored
 * or was interrupted by sync IO.
 *
 * Without Cache Components a page is `static` or `dynamic`, recorded when its
 * response finishes. It is `dynamic` when the render read request data
 * (`cookies()`, `headers()`, a search param), fetched without caching
 * (`cache: 'no-store'`, `revalidate: 0`), set `dynamic = 'force-dynamic'` or
 * `revalidate = 0`, or has a dynamic segment with no `generateStaticParams`.
 */
export type RouteRendering = 'static' | 'partial-prerender' | 'dynamic'

export interface RouteRenderingEntry {
  /** The path that was requested, such as `/blog/hello`. */
  pathname: string
  /** The App Router route that rendered it, such as `/blog/[slug]`. */
  route: string | null
  rendering: RouteRendering
  timestamp: number
}

export const MAX_ROUTE_RENDERINGS = 200

// Shared via globalThis, so that every copy of this module in the process
// (e.g. one bundled into a pre-compiled server runtime) records into the same
// map.
const ROUTE_RENDERINGS_KEY = Symbol.for('next.mcp.routeRenderings')
const _global = globalThis as typeof globalThis & {
  [ROUTE_RENDERINGS_KEY]?: Map<string, RouteRenderingEntry>
}

export function getRouteRenderings(): Map<string, RouteRenderingEntry> {
  return (_global[ROUTE_RENDERINGS_KEY] ??= new Map())
}

export function recordRouteRendering(
  pathname: string,
  route: string | null,
  rendering: RouteRendering
): void {
  const entries = getRouteRenderings()
  // Re-inserting moves the path to the end, so the oldest is dropped first.
  entries.delete(pathname)
  while (entries.size >= MAX_ROUTE_RENDERINGS) {
    entries.delete(entries.keys().next().value!)
  }
  entries.set(pathname, { pathname, route, rendering, timestamp: Date.now() })
}

/** A route that failed validation does not build, so it has no rendering. */
export function forgetRouteRendering(pathname: string): void {
  getRouteRenderings().delete(pathname)
}

const COOKIE_READS_KEY = Symbol.for('next.mcp.cookieReads')
const _reads = globalThis as typeof globalThis & {
  [COOKIE_READS_KEY]?: Map<string, number>
}

/** When each route last called `cookies()`. */
export function getCookieReads(): Map<string, number> {
  return (_reads[COOKIE_READS_KEY] ??= new Map())
}

export function recordCookieRead(route: string): void {
  getCookieReads().set(route, Date.now())
}
