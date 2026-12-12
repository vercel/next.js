import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { getPkgManager } from '../lib/helpers/get-pkg-manager'
import { printAndExit } from '../server/lib/utils'
import { discoverGraphRoutes, resolveRouteGraph } from './next-graph'
import type { GraphRow } from '@next/route-graph'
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

export async function prepareRouteSource(dir: string) {
  // A copy hoisted by another project is not an installation in this app.
  let manifest
  try {
    manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const name = '@next/route-graph'
  const declared =
    manifest?.devDependencies?.[name] ||
    manifest?.dependencies?.[name] ||
    manifest?.optionalDependencies?.[name]
  const graph = declared ? resolveRouteGraph(dir) : undefined
  if (!graph) {
    const next = require('../../package.json') as {
      version: string
      devDependencies?: Record<string, string>
    }
    // Commit previews record the matching tarball in the Next.js manifest.
    const preview = next.devDependencies?.[name]
    const spec = preview?.startsWith('https://')
      ? preview
      : name + '@' + next.version
    const pm = getPkgManager(dir)
    const install = pm === 'npm' ? 'npm install --save-dev' : pm + ' add --dev'
    return printAndExit(
      `To use --route graph, install ${name} in this app and rerun the check:\n\n  ${install} ${spec}`
    )
  }

  return async (
    routes: RouteResult[],
    getConfig: () => Promise<NextConfigComplete>
  ) => {
    const config = await getConfig()
    const context = await discoverGraphRoutes(dir, config)
    const patterns = getSortedRoutes([
      ...new Set(context.entries.map((e) => e.route)),
    ])
    const resolved = new Map<string, RouteSource>()
    for (const route of routes) {
      if (
        route.skipped ||
        route.redirect ||
        route.status === null ||
        route.status === 404
      )
        continue
      let pathname = route.route.split(/[?#]/)[0].replace(/\/+$/, '') || '/'
      if (
        config.basePath &&
        (pathname === config.basePath ||
          pathname.startsWith(config.basePath + '/'))
      ) {
        pathname = pathname.slice(config.basePath.length) || '/'
      }
      const pattern = patterns.find(
        (p) => p === pathname || getRouteRegex(p).re.test(pathname)
      )
      if (!pattern) continue
      const pages = context.entries.filter(
        (e) => e.route === pattern && e.kind === 'page'
      )
      if (!pages.length) continue

      let source = resolved.get(pattern)
      if (!source) {
        const rows = await graph.queryRouteGraph(dir, context, 'traps', pattern)
        source = {
          pattern,
          files: pages.map((p) => graph.projectPath(dir, p.filePath)),
          ...summarizeRouteReads(rows),
        }
        resolved.set(pattern, source)
      }
      route.source = source
    }
  }
}
