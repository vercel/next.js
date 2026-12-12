import { execFile } from 'node:child_process'
import path from 'node:path'
import { createRequire } from 'node:module'
import { promisify } from 'node:util'
import type { RouteResult } from './next-check'

const run = promisify(execFile)
const MAX_SITES = 4
const GRAPH_BUDGET_MS = 8_000

// Resolve the native package directly, including pnpm's nested installation
// under the SDK. Looking up the manifest loads no SDK code.
export function findTurbograph(dir: string): string | undefined {
  const resolve = createRequire(path.join(dir, 'package.json')).resolve
  const paths = [dir]
  try {
    paths.push(
      path.dirname(resolve('@vercel/turbograph/package.json', { paths }))
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND')
      throw error
  }
  try {
    return resolve(
      `@vercel/turbograph-${process.platform}-${process.arch}/bin/turbograph`,
      { paths }
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND')
      throw error
  }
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
    report.schema !== 'turbograph-query/1' ||
    report.query !== 'traps' ||
    !Array.isArray(report.results)
  ) {
    throw new Error('Unsupported Turbograph response')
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
  dir: string,
  binary: string,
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
        const { stdout } = await run(
          binary,
          ['query', 'traps', target, '--json'],
          {
            cwd: dir,
            timeout,
            killSignal: 'SIGKILL',
            maxBuffer: 1024 * 1024,
            encoding: 'utf8',
          }
        )
        seen.set(target, summarize(stdout))
      } catch (error) {
        // execFile errors can include the entire child output. Keep it out of
        // the check report and preserve the runtime diagnostics.
        if ((error as { killed?: boolean }).killed)
          return 'Route source analysis stopped before it finished.'
        note = 'Turbograph could not trace one or more routes.'
        seen.set(target, undefined)
      }
    }
    const source = seen.get(target)
    if (source) route.source = source
  }
  return note
}
