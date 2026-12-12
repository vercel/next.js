import { projectPath, tracePageRoutes, type GraphRow } from '@next/route-graph'
import { discoverGraphRoutes } from './next-graph'
import type { NextConfigComplete } from '../server/config-shared'
import type { RouteResult } from './next-check'
import { getRouteRegex } from '../shared/lib/router/utils/route-regex'
import { getSortedRoutes } from '../shared/lib/router/utils/sorted-routes'

export type RouteSource = {
  pattern: string
  files: string[]
  reads: { site: string; location: string; boundary?: string }[]
  more: boolean
}

const location = (row: GraphRow) =>
  row.line === undefined ? row.file : `${row.file}:${row.line}:${row.column}`

export function summarizeRouteReads(
  rows: GraphRow[]
): Pick<RouteSource, 'reads' | 'more'> {
  const reads: RouteSource['reads'] = []
  const boundaries: (string | undefined)[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    const depth = row.depth ?? 0
    boundaries.length = depth
    const boundary = boundaries[depth - 1]
    boundaries[depth] = row.kind === 'boundary' ? location(row) : boundary
    if (row.kind !== 'await' && row.kind !== 'read') continue
    const loc = location(row)
    const key = JSON.stringify([loc, boundary])
    if (seen.has(key)) continue
    if (reads.length === 4) return { reads, more: true }
    seen.add(key)
    const detail = row.detail.replace(/\s+/g, ' ').trim()
    reads.push({
      site:
        row.kind +
        ' ' +
        (detail.length > 100 ? detail.slice(0, 99) + '…' : detail),
      location: loc,
      boundary,
    })
  }
  return { reads, more: false }
}

export async function attachRouteSource(
  dir: string,
  routes: RouteResult[],
  config: NextConfigComplete
) {
  const context = await discoverGraphRoutes(dir, config)
  const pages = context.entries.filter((entry) => entry.kind === 'page')
  const patterns = getSortedRoutes([
    ...new Set(context.entries.map((entry) => entry.route)),
  ]).map((pattern) => ({ pattern, regex: getRouteRegex(pattern).re }))
  const matches = new Map<string, RouteResult[]>()
  for (const route of routes) {
    let pathname =
      (route.path ?? route.route).split(/[?#]/)[0].replace(/\/+$/, '') || '/'
    if (
      config.basePath &&
      (pathname === config.basePath ||
        pathname.startsWith(config.basePath + '/'))
    ) {
      pathname = pathname.slice(config.basePath.length) || '/'
    }
    const match = patterns.find(({ regex }) => regex.test(pathname))
    if (!match) continue
    const existing = matches.get(match.pattern)
    if (existing) existing.push(route)
    else matches.set(match.pattern, [route])
  }
  const selected = pages.filter((page) => matches.has(page.route))
  if (!selected.length) return
  const traces = await tracePageRoutes(dir, context, selected)
  for (const [pattern, rows] of traces) {
    const source = {
      pattern,
      files: selected
        .filter((page) => page.route === pattern)
        .map((page) => projectPath(dir, page.filePath)),
      ...summarizeRouteReads(rows),
    }
    for (const route of matches.get(pattern)!) route.source = source
  }
}
