// Copied with the replay helper outside the project so changing Next.js
// versions cannot change the verifier midway through a migration.
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { readRequestPlan, replayPagesRouter } from './replay-pages-router'
import type { Rewrite } from '../load-custom-routes'
import type { PagesRouterInventory } from './pages-router'

type Progress = Record<
  string,
  {
    outcome: string
    evidence: string
    buildId?: string
    appRoute?: string
  }
>

// Production manifests, rather than source files, account for custom page
// extensions, route groups, and source trees shadowed by a root directory.
export function checkPagesRouter(
  inventory: PagesRouterInventory,
  progress: Progress,
  distDir: string
) {
  function read(file: string) {
    return JSON.parse(readFileSync(join(distDir, file), 'utf8'))
  }
  readFileSync(join(distDir, 'BUILD_ID'), 'utf8')
  const { config } = read('required-server-files.json')
  const basePath: string = config.basePath ?? ''
  const locales: string[] = config.i18n?.locales ?? []
  const pages = new Set(Object.keys(read('server/pages-manifest.json')))
  const appFile = 'app-path-routes-manifest.json'
  // A Pages-only baseline has no App manifest.
  const app: Record<string, string> = existsSync(join(distDir, appFile))
    ? read(appFile)
    : {}
  const ui = new Set<string>()
  const handlers = new Set<string>()
  for (const [key, route] of Object.entries(app)) {
    if (key === '/_not-found/page' || key === '/_global-error/page') continue
    if (key.endsWith('/page')) ui.add(route)
    if (key.endsWith('/route')) handlers.add(route)
  }

  // Moving a page to a different Pages URL (for example behind a rewrite)
  // must not make an incomplete migration look like an App-only build.
  const expectedPages = new Set([
    '/_app',
    '/_error',
    '/_document',
    '/404',
    '/500',
    ...inventory.pages.map(({ route }) => route),
    ...inventory.api.map(({ route }) => route),
  ])
  const unexpectedPages = [...pages].filter((path) => {
    if (expectedPages.has(path)) return false
    const [, locale] = path.split('/')
    return (
      !locales.includes(locale) ||
      !expectedPages.has(path.slice(locale.length + 1) || '/')
    )
  })
  const cacheComponents = config.cacheComponents === true
  const moved: string[] = []
  const retained: string[] = []
  const endpoints: string[] = []
  const missing: string[] = []
  const conflicts: string[] = []
  const rewritten: string[] = []
  const localized: string[] = []
  const unverified: string[] = []

  // Rewrite rules include basePath. The filesystem manifests do not.
  function publicPath(route: string) {
    return basePath && route === '/' ? basePath : basePath + route
  }

  // Index only unconditional aliases to App pages. A request satisfying a
  // header or query condition says nothing about the other visits to that URL.
  let aliases: Set<string> | undefined
  function hasRewrite(route: string) {
    if (!aliases) {
      aliases = new Set()
      const destinations = new Set([...ui].map(publicPath))
      // A query on a root destination (/?view=...) preserves the slash.
      if (basePath && ui.has('/')) destinations.add(basePath + '/')
      const { rewrites } = read('routes-manifest.json')
      const rules: Rewrite[] = [
        ...rewrites.beforeFiles,
        ...rewrites.afterFiles,
        ...rewrites.fallback,
      ]
      for (const rule of rules) {
        if (rule.has?.length || rule.missing?.length) continue
        if (destinations.has(rule.destination.split('?')[0])) {
          aliases.add(rule.source)
        }
      }
    }
    const source = route.replace(/\[([a-zA-Z0-9_]+)\]/g, ':$1')
    return aliases.has(publicPath(source))
  }

  for (const { route } of inventory.pages) {
    const record = progress[route]
    const outcome = record?.evidence?.trim() ? record.outcome : 'pending'
    // Automatic static optimization replaces a Pages entry with one key per locale.
    const localizedPages =
      locales.length > 0 &&
      locales.every((locale) =>
        pages.has(`/${locale}${route === '/' ? '' : route}`)
      )
    if (pages.has(route) || localizedPages) {
      if (ui.has(route) || handlers.has(route)) conflicts.push(route)
      else retained.push(route)
      if (outcome !== 'retained') unverified.push(route)
    } else if (ui.has(route)) {
      moved.push(route)
      if (outcome !== 'migrated') unverified.push(route)
    } else if (
      handlers.has(route) ||
      (outcome === 'endpoint' &&
        inventory.i18n &&
        record.appRoute &&
        handlers.has(record.appRoute) &&
        /^\/\[[^/]+\]/.test(record.appRoute) &&
        (record.appRoute.slice(record.appRoute.indexOf(']') + 1) || '/') ===
          route)
    ) {
      endpoints.push(route)
      if (outcome !== 'endpoint') unverified.push(route)
    } else if (
      outcome === 'localized' &&
      inventory.i18n &&
      record.appRoute &&
      ui.has(record.appRoute) &&
      /^\/\[[^/]+\]/.test(record.appRoute) &&
      (record.appRoute.slice(record.appRoute.indexOf(']') + 1) || '/') === route
    ) {
      // Proxy and domain behavior require separate runtime evidence.
      localized.push(route)
    } else if (outcome === 'rewritten' && hasRewrite(route)) {
      rewritten.push(route)
    } else {
      missing.push(route)
    }
  }
  const missingApi = inventory.api
    .filter(({ route }) => !pages.has(route) && !handlers.has(route))
    .map(({ route }) => route)
  const missingApp = [
    ...inventory.appPages.filter((route) => !ui.has(route)),
    ...inventory.appHandlers.filter((route) => !handlers.has(route)),
  ]
  return {
    cacheComponents,
    basePathChanged: basePath !== inventory.basePath,
    missingApp,
    unexpectedPages,
    rewritten,
    localized,
    moved,
    retained,
    endpoints,
    missing,
    missingApi,
    conflicts,
    unverified,
  }
}

async function main() {
  const inventory: PagesRouterInventory = JSON.parse(
    readFileSync(join(__dirname, 'routes.json'), 'utf8')
  )
  const progress: Progress = JSON.parse(
    readFileSync(join(__dirname, 'progress.json'), 'utf8')
  )
  const [mode, port, distDir = inventory.distDir] = process.argv.slice(2)
  if (
    (mode !== '--baseline' && mode !== '--verify') ||
    !port ||
    process.argv.length > 5
  ) {
    throw new Error(
      'Run check-pages-router.cjs --baseline PORT [distDir] before migrating, then --verify PORT [distDir] on the new build. Manifest checks alone cannot verify a migration.'
    )
  }
  const result = checkPagesRouter(inventory, progress, distDir)
  const baseline = mode === '--baseline'
  if (
    baseline &&
    (result.basePathChanged ||
      result.retained.length !== inventory.pages.length ||
      result.missingApi.length ||
      result.missingApp.length ||
      result.unexpectedPages.length ||
      result.cacheComponents !== inventory.cacheComponents)
  ) {
    throw new Error(
      'Capture the baseline from the original production build, before moving routes or changing Cache Components.'
    )
  }
  const plan = readRequestPlan(inventory)
  const retained = new Set(result.retained)
  const { nonHtmlRoutes, ...replay } = await replayPagesRouter(
    inventory,
    distDir,
    port,
    baseline,
    plan,
    retained
  )
  if (baseline) {
    console.log(JSON.stringify({ mode, ...replay }, null, 2))
    return
  }

  // Progress describes the result, not permission to reduce the original scope.
  const endpoints = new Set(result.endpoints)
  const nonHtml = new Set(nonHtmlRoutes)
  const stale: string[] = []
  const scopeChanges: string[] = []
  for (const { route } of inventory.pages) {
    if (progress[route]?.buildId !== replay.buildId) stale.push(route)
    const expected = plan.exceptions?.[route]
    const actual = retained.has(route)
      ? 'retained'
      : endpoints.has(route)
        ? 'endpoint'
        : undefined
    if (expected !== actual) scopeChanges.push(route)
  }
  const app = new Set([
    ...result.moved,
    ...result.localized,
    ...result.rewritten,
  ])
  const migratedNonHtmlEndpoints = result.endpoints.filter((route) =>
    nonHtml.has(route)
  )
  const splitGroups = (plan.sameRouter ?? []).filter(
    (group) =>
      group.some((route) => retained.has(route)) &&
      group.some((route) => app.has(route))
  )
  const pagesVerified = !(
    scopeChanges.length ||
    splitGroups.length ||
    stale.length ||
    replay.changes.length ||
    replay.newEmptyShells.length ||
    replay.configChanges.length ||
    result.basePathChanged ||
    result.missing.length ||
    result.missingApi.length ||
    result.missingApp.length ||
    result.unexpectedPages.length ||
    result.conflicts.length ||
    result.unverified.length ||
    !(app.size + migratedNonHtmlEndpoints.length)
  )
  const scopeVerified = pagesVerified && result.cacheComponents
  const fullMigration =
    scopeVerified &&
    app.size + migratedNonHtmlEndpoints.length === inventory.pages.length
  console.log(
    JSON.stringify(
      {
        mode,
        pagesVerified,
        scopeVerified,
        fullMigration,
        ...result,
        stale,
        scopeChanges,
        splitGroups,
        ...replay,
      },
      null,
      2
    )
  )
  if (!scopeVerified) process.exitCode = 1
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(
      'Could not check the migration.',
      error instanceof Error ? error.message : error
    )
    process.exitCode = 1
  })
}
