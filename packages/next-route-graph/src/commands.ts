import { discover, matchingRoutes } from './discover'
import {
  queryRouteGraph,
  tracePageRoutes,
  formatGraph,
  type RouteManifest,
} from './index'
import { auditProject } from './audit'

type TraceNode = {
  kind: string
  label: string
  site?: string
  note?: string
  children: TraceNode[]
}

async function trace(root: string, manifest: RouteManifest, target: string) {
  const pages = matchingRoutes(manifest, target).filter(
    (p) => p.kind === 'page'
  )
  const results: TraceNode[] = []
  let exhaustive = true
  for (const page of pages) {
    const result: TraceNode = {
      kind: 'route',
      label: page.route,
      note: '/' + page.filePath,
      children: [],
    }
    const traces = await tracePageRoutes(root, manifest, [page])
    const stack = [result]
    for (const row of traces.get(page.route) ?? []) {
      const depth = Math.min(row.depth ?? 0, stack.length - 1)
      stack.length = depth + 1
      const node: TraceNode = {
        kind:
          row.kind === 'await'
            ? 'active'
            : row.kind === 'boundary'
              ? 'suspense'
              : row.kind,
        label:
          row.kind === 'await'
            ? 'await ' + row.detail
            : row.kind === 'boundary'
              ? '<Suspense> ' + row.detail
              : row.detail,
        site:
          '/' + row.file + (row.line ? ':' + row.line + ':' + row.column : ''),
        children: [],
      }
      if (row.kind === 'unresolved') exhaustive = false
      stack[depth].children.push(node)
      stack.push(node)
    }
    results.push(result)
  }
  return { schema: 'next-route-graph/1', query: 'traps', results, exhaustive }
}

export async function main(root: string, argv: string[]) {
  const args = argv.filter((a) => a !== '--json')
  const json = args.length !== argv.length
  const [command, lens, target] = args
  if (command === '--help' || (command !== 'audit' && command !== 'query')) {
    console.error(
      'Usage: next-route-graph audit [--json] | query <routes|traps|callers|peers> [target] [--json]'
    )
    return command === '--help' ? 0 : 2
  }
  const manifest = discover(root)
  if (command === 'audit') {
    if (args.length !== 1)
      throw new Error('Usage: next-route-graph audit [--json]')
    const report = auditProject(root, manifest)
    if (json) console.log(JSON.stringify(report))
    else {
      for (const d of report.diagnostics)
        console.log(
          d.severity +
            ' ' +
            d.ruleId +
            ' ' +
            d.location.file +
            ':' +
            d.location.line +
            ':' +
            d.location.column +
            ' ' +
            d.message
        )
      console.log(
        report.summary.errors +
          ' errors, ' +
          report.summary.warnings +
          ' warnings'
      )
    }
    return report.summary.errors ? 1 : 0
  }
  if (!lens || args.length > 3)
    throw new Error('Expected a query name and an optional target')
  if (lens === 'traps' && target && json)
    console.log(JSON.stringify(await trace(root, manifest, target)))
  else {
    const pages =
      lens === 'traps' && target ? matchingRoutes(manifest, target) : []
    const rows = await queryRouteGraph(
      root,
      manifest,
      lens,
      pages[0]?.route ?? target
    )
    console.log(json ? JSON.stringify(rows) : formatGraph(rows))
  }
  return 0
}
