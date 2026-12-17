import { relative, resolve, sep } from 'node:path'

export interface RouteManifest {
  entries: Array<{ route: string; filePath: string; kind: 'page' | 'handler' }>
  layouts: string[]
  appDir?: string
  pageExtensions: string[]
  tsconfigPath: string
  distDir: string
}

export interface GraphRow {
  kind: string
  detail: string
  file: string
  line?: number
  column?: number
  guarded?: boolean
  segment?: string
  depth?: number
}

export function projectPath(root: string, file: string) {
  return relative(root, resolve(root, file)).split(sep).join('/')
}

export async function queryRouteGraph(
  root: string,
  manifest: RouteManifest,
  query: string,
  target?: string
): Promise<GraphRow[]> {
  const entries = [...manifest.entries].sort(
    (a, b) =>
      a.route.localeCompare(b.route) || a.filePath.localeCompare(b.filePath)
  )
  if (query === 'routes') {
    if (target) throw new Error('routes takes no target.')
    return entries.map(({ route, filePath, kind }) => ({
      kind,
      detail: route,
      file: projectPath(root, filePath),
    }))
  }
  if (query === 'traps') {
    const pages = entries.filter(
      (entry) => entry.route === target && entry.kind === 'page'
    )
    if (!pages.length) {
      throw new Error(
        'Expected a page pattern from next-route-graph query routes, e.g. /products/[id].'
      )
    }
    const results = await tracePageRoutes(root, manifest, pages)
    return results.get(pages[0].route)!
  }
  if (query !== 'callers' && query !== 'peers') {
    throw new Error('Unknown graph query: ' + query)
  }
  if (!target || !/^.+#[^#]+$/.test(target)) {
    throw new Error(query + ' expects <project-relative-file>#<symbol>.')
  }
  const { SourceProject } = await import('./project')
  return new SourceProject(root, manifest).related(query, target)
}

// Build one TypeScript program for all named pages and their imports.
export async function tracePageRoutes(
  root: string,
  manifest: RouteManifest,
  pages: RouteManifest['entries']
): Promise<Map<string, GraphRow[]>> {
  const { traceRoutes } = await import('./traps')
  return traceRoutes(root, manifest, pages)
}

export function formatGraph(rows: GraphRow[]) {
  if (!rows.length) return 'No matching sites.'
  return rows
    .map(
      ({ kind, detail, file, line, column, depth = 0 }) =>
        '  '.repeat(depth) +
        kind +
        ' ' +
        detail +
        '  ' +
        file +
        (line === undefined ? '' : ':' + line + ':' + column)
    )
    .join('\n')
}
