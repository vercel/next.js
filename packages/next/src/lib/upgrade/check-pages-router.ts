// Copied beside the inventory outside the project. This must run without
// Next.js or any other dependencies after the agent changes versions.
import { readFileSync } from 'fs'
import { join } from 'path'
import type { PagesRouterInventory } from './pages-router'

type Progress = Record<
  string,
  { outcome: string; evidence: string; appRoute?: string }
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
  const locales: string[] = config.i18n?.locales ?? []
  const pages = new Set(Object.keys(read('server/pages-manifest.json')))
  const app: Record<string, string> = read('app-path-routes-manifest.json')
  const ui = new Set<string>()
  const handlers = new Set<string>()
  for (const [key, route] of Object.entries(app)) {
    if (key.endsWith('/page')) ui.add(route)
    if (key.endsWith('/route')) handlers.add(route)
  }

  const cacheComponents = config.cacheComponents === true
  const moved: string[] = []
  const retained: string[] = []
  const endpoints: string[] = []
  const missing: string[] = []
  const conflicts: string[] = []
  const rewritten: string[] = []
  const localized: string[] = []
  const unverified: string[] = []

  // Recognize simple, explicitly verified aliases only. A matching route
  // pattern alone cannot establish that a rewrite serves the intended UI.
  function hasRewrite(route: string) {
    const source = route.replace(/\[([a-zA-Z0-9_]+)\]/g, ':$1')
    const { rewrites } = read('routes-manifest.json')
    const rules: { source: string; destination: string }[] = [
      ...rewrites.beforeFiles,
      ...rewrites.afterFiles,
      ...rewrites.fallback,
    ]
    return rules.some(
      (rule) => rule.source === source && ui.has(rule.destination.split('?')[0])
    )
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
    } else if (handlers.has(route)) {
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
    missingApp,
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

if (require.main === module) {
  try {
    const inventory: PagesRouterInventory = JSON.parse(
      readFileSync(join(__dirname, 'routes.json'), 'utf8')
    )
    const progress: Progress = JSON.parse(
      readFileSync(join(__dirname, 'progress.json'), 'utf8')
    )
    const result = checkPagesRouter(
      inventory,
      progress,
      process.argv[2] ?? inventory.distDir
    )
    console.log(JSON.stringify(result, null, 2))
    if (
      !result.cacheComponents ||
      result.missing.length ||
      result.missingApi.length ||
      result.missingApp.length ||
      result.conflicts.length ||
      result.unverified.length ||
      (!result.moved.length &&
        !result.rewritten.length &&
        !result.localized.length)
    ) {
      process.exitCode = 1
    }
  } catch (error) {
    console.error(
      'Could not check the migration. Check the original inventory, progress file and production build directory.',
      error instanceof Error ? error.message : error
    )
    process.exitCode = 1
  }
}
