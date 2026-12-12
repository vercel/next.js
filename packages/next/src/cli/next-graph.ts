import { createRequire } from 'node:module'
import { join, relative } from 'node:path'

import { findPagesDir } from '../lib/find-pages-dir'
import { isAPIRoute } from '../lib/is-api-route'
import { createValidFileMatcher } from '../server/lib/find-page-file'
import { discoverRoutes } from '../build/route-discovery'
import loadConfig from '../server/config'
import type { NextConfigComplete } from '../server/config-shared'
import { PHASE_DEVELOPMENT_SERVER } from '../shared/lib/constants'

export function resolveRouteGraph(dir: string) {
  const projectRequire = createRequire(join(dir, 'package.json'))
  let entry: string
  try {
    entry = projectRequire.resolve('@next/route-graph')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND') return
    throw error
  }
  return projectRequire(entry) as typeof import('@next/route-graph')
}

export async function discoverGraphRoutes(
  dir: string,
  config: NextConfigComplete
) {
  const { appDir, pagesDir } = findPagesDir(dir)
  const matcher = createValidFileMatcher(config.pageExtensions, appDir)
  const routes = await discoverRoutes({
    validFileMatcher: matcher,
    appDir,
    pagesDir,
    baseDir: dir,
    isDev: false,
    isSrcDir:
      appDir === join(dir, 'src', 'app') ||
      pagesDir === join(dir, 'src', 'pages'),
    pageExtensions: config.pageExtensions,
  })
  return {
    entries: [
      ...routes.appRoutes.map((r) => ({
        ...r,
        kind: matcher.isMetadataFile(r.filePath)
          ? ('handler' as const)
          : ('page' as const),
      })),
      ...routes.appRouteHandlers.map((r) => ({
        ...r,
        kind: 'handler' as const,
      })),
      ...routes.pageRoutes.map((r) => ({
        ...r,
        kind: isAPIRoute(r.route) ? ('handler' as const) : ('page' as const),
      })),
      ...routes.pageApiRoutes.map((r) => ({ ...r, kind: 'handler' as const })),
    ],
    layouts: routes.layoutRoutes.map((r) => r.filePath),
    appDir: appDir && relative(dir, appDir),
    pageExtensions: config.pageExtensions,
    tsconfigPath: config.typescript.tsconfigPath ?? 'tsconfig.json',
    distDir: config.distDir,
  }
}

export async function nextGraph(
  lens: string,
  target: string | undefined,
  json: boolean
) {
  const dir = process.cwd()
  const graph = resolveRouteGraph(dir)
  if (!graph) {
    console.error(
      'Install @next/route-graph as a dev dependency matching your next version to use next graph.'
    )
    process.exitCode = 1
    return
  }
  const config = await loadConfig(PHASE_DEVELOPMENT_SERVER, dir, {
    silent: true,
  })
  const context = await discoverGraphRoutes(dir, config)
  try {
    const rows = await graph.queryRouteGraph(dir, context, lens, target)
    console.log(json ? JSON.stringify(rows) : graph.formatGraph(rows))
  } catch (error) {
    if (!(error instanceof Error)) throw error
    console.error(error.message)
    process.exitCode = 1
  }
}
