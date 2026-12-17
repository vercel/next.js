import path from 'node:path'
import { createRequire } from 'node:module'
import type { RouteResult } from './next-check'

const MAX_SITES = 4
const GRAPH_BUDGET_MS = 8_000

type RouteGraph = {
  queryRoute(route: string, timeout: number): Promise<string>
}

export function loadRouteGraph(dir: string): RouteGraph | undefined {
  const fromProject = createRequire(path.join(dir, 'package.json'))
  let adapter: string
  try {
    adapter = fromProject.resolve('@next/route-graph')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw err
    // Eval preview only: the trace ships as a dependency of next, so it is
    // there without the app installing it.
    try {
      adapter = require.resolve('@next/route-graph')
    } catch {
      return
    }
  }
  return require(adapter).openProject(dir)
}

type Site = { label: string; location: string; detail?: string }
export type RouteSource = {
  file: string
  sites: Site[]
  partial: boolean
  truncated: boolean
}

type GraphNode = {
  kind: string
  label: string
  site?: string
  note?: string
  children: GraphNode[]
}

function compact(text: string, limit: number) {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > limit ? line.slice(0, limit - 1) + '…' : line
}

function summarize(stdout: string): RouteSource | undefined {
  const report = JSON.parse(stdout)
  if (
    report.schema !== 'next-route-graph/1' ||
    report.query !== 'traps' ||
    !Array.isArray(report.results)
  ) {
    throw new Error('Unsupported route graph response')
  }
  const roots: GraphNode[] = report.results.filter(
    (node: GraphNode) => node.kind === 'route' && node.note
  )
  // Multiple route roots can match a concrete URL. Avoid attributing one
  // page's source to another.
  if (roots.length !== 1) return
  const root = roots[0]
  const sites: Site[] = []
  const pending = [...root.children].reverse()
  let truncated = false
  while (pending.length) {
    const node = pending.pop()!
    if (node.site && (node.kind === 'active' || node.kind === 'suspense')) {
      if (sites.length === MAX_SITES) {
        truncated = true
        break
      }
      sites.push({
        label: compact(node.label, 100),
        location: compact(node.site.replace(/^\//, ''), 180),
        detail: node.note ? compact(node.note, 140) : undefined,
      })
    }
    for (let i = node.children.length - 1; i >= 0; i--)
      pending.push(node.children[i])
  }
  return {
    file: compact(root.note!.replace(/^\//, ''), 180),
    sites,
    partial: report.exhaustive !== true,
    truncated,
  }
}

export async function attachRouteSource(
  graph: RouteGraph,
  routes: RouteResult[],
  basePath: string
) {
  const deadline = Date.now() + GRAPH_BUDGET_MS
  const seen = new Map<string, RouteSource | undefined>()
  let note: string | undefined
  for (const route of routes) {
    let target = route.route.split(/[?#]/)[0].replace(/\/+$/, '') || '/'
    if (
      basePath &&
      (target === basePath || target.startsWith(basePath + '/'))
    ) {
      target = target.slice(basePath.length) || '/'
    }
    if (!target.startsWith('/') || target.startsWith('//')) continue
    if (!seen.has(target)) {
      const timeout = deadline - Date.now()
      if (timeout <= 0) return 'Route source analysis reached its time limit.'
      try {
        const stdout = await graph.queryRoute(target, timeout)
        seen.set(target, summarize(stdout))
      } catch (error) {
        // execFile errors can include the entire child output. Keep it out of
        // the check report and preserve the runtime diagnostics.
        if ((error as { killed?: boolean }).killed)
          return 'Route source analysis stopped before it finished.'
        note = 'Could not trace one or more routes.'
        seen.set(target, undefined)
      }
    }
    const source = seen.get(target)
    if (source) route.source = source
  }
  return note
}
