// Shipped beside check-pages-router.cjs. Only the optional browser cases
// resolve a dependency from the project; HTTP replay needs just Node.
import { createHash } from 'crypto'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { createRequire } from 'module'
import { join } from 'path'
import type { PagesRouterInventory } from './pages-router'

type Plan = {
  paths: Record<string, string[]>
  browser: { path: string; selector: string }[]
}
type Probe = {
  route: string
  path: string
  language?: string
  cookie?: string
  negative?: boolean
}
type Observation = Record<string, string | number | null>
type Baseline = { plan: string; buildId: string; observations: Observation[] }

function fingerprint(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

function localPath(path: string) {
  if (
    typeof path !== 'string' ||
    !path.startsWith('/') ||
    /^\/\/|[\\#\s\p{Cc}]/u.test(path)
  ) {
    throw new Error(
      'Use local paths starting with a single slash in requests.json.'
    )
  }
  const url = new URL(path, 'http://127.0.0.1')
  if (url.pathname !== path.split('?')[0])
    throw new Error('Use normalized, URL-encoded paths in requests.json.')
  return url.pathname
}

function probesFor(
  inventory: PagesRouterInventory,
  plan: Plan,
  distDir: string,
  baseline: boolean
) {
  const { i18n } = inventory
  const probes: Probe[] = []
  // A slash redirect can hide a broken destination. Probe both variants
  // without following redirects, preserving repeated query parameters.
  function add(
    route: string,
    path: string,
    variant?: Pick<Probe, 'language' | 'cookie' | 'negative'>
  ) {
    const pathname = localPath(path)
    probes.push({ route, path, ...variant })
    if (pathname !== '/' || inventory.basePath) {
      const alternate = pathname.endsWith('/')
        ? pathname.slice(0, -1)
        : pathname + '/'
      probes.push({
        route,
        path: alternate + path.slice(pathname.length),
        ...variant,
      })
    }
  }
  let routes:
    | {
        dynamicRoutes: { page: string; regex: string }[]
        staticRoutes: { page: string }[]
      }
    | undefined
  for (const { route } of inventory.pages) {
    const paths = plan.paths[route]
    if (!Array.isArray(paths) || !paths.length)
      throw new Error(`Add a concrete path for ${route} in requests.json.`)
    for (const path of paths) {
      const pathname = localPath(path)
      if (baseline) {
        // Match concrete samples against the *original* build, not the new
        // router, which may use rewrites or different parameter names.
        if (route.includes('[')) {
          routes ??= JSON.parse(
            readFileSync(join(distDir, 'routes-manifest.json'), 'utf8')
          )
          const match = routes?.dynamicRoutes.find((entry) =>
            new RegExp(entry.regex).test(pathname)
          )
          if (
            match?.page !== route ||
            pathname.includes('[') ||
            routes?.staticRoutes.some(
              ({ page }) => page === (pathname.replace(/\/$/, '') || '/')
            )
          )
            throw new Error(`Invalid sample for ${route}.`)
        } else if ((pathname.replace(/\/$/, '') || '/') !== route) {
          throw new Error(`Invalid sample for ${route}.`)
        }
      }
      add(route, path)
      for (const locale of i18n?.locales ?? []) {
        const suffix = pathname === '/' ? path.slice(1) : path
        add(route, `/${locale}${suffix}`)
      }
    }
  }
  if (i18n) {
    // Check real behavior even when automatic detection was disabled. An
    // App migration must not silently introduce redirects either.
    for (const [i, language] of i18n.locales.entries()) {
      add('/', '/', { language })
      const cookie = i18n.locales[(i + 1) % i18n.locales.length]
      if (cookie !== language) add('/', '/', { language, cookie })
    }
    add('/', '/__next_upgrade_unknown_locale__', { negative: true })
  }
  for (const { path, selector } of plan.browser) {
    localPath(path)
    if (typeof selector !== 'string' || !selector.trim())
      throw new Error('Provide a stable browser selector.')
  }
  return probes
}

async function get(
  origin: string,
  path: string,
  headers: Record<string, string> = {}
) {
  localPath(path)
  const response = await fetch(origin + path, {
    headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(15000),
  })
  // Never persist response bodies. Bound memory even for streamed responses.
  const reader = response.body?.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  while (reader) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > 8 * 1024 * 1024) {
      await reader.cancel()
      throw new Error('Response exceeds the 8 MiB replay limit.')
    }
    chunks.push(value)
  }
  return { response, body: Buffer.concat(chunks) }
}

async function observe(
  origin: string,
  basePath: string,
  probe: Probe
): Promise<Observation> {
  const headers: Record<string, string> = {}
  if (probe.language) headers['Accept-Language'] = probe.language
  if (probe.cookie) headers.Cookie = `NEXT_LOCALE=${probe.cookie}`
  const { response, body } = await get(origin, basePath + probe.path, headers)
  const type = response.headers.get('content-type')?.split(';')[0] ?? null
  const html =
    type === 'text/html'
      ? body.toString('utf8').match(/<html\b[^>]*>/i)?.[0]
      : null
  const location = response.headers.get('location')
  const target = location?.startsWith(origin + '/')
    ? location.slice(origin.length)
    : location
  const sourcePath = (basePath + probe.path).split('?')[0]
  const slashRedirect =
    target?.split('?')[0] ===
    (sourcePath.endsWith('/') ? sourcePath.slice(0, -1) : sourcePath + '/')
  // Login redirects can contain private query parameters. Compare their
  // destinations without recording them or the generated locale cookie.
  return {
    status: response.status,
    slashRedirect: Number(slashRedirect),
    location: target ? fingerprint(target) : null,
    cacheControl: response.headers.get('cache-control'),
    type,
    language: response.headers.get('content-language'),
    lang: html?.match(/\slang=["']([^"']*)["']/i)?.[1] ?? null,
    dir: html?.match(/\sdir=["']([^"']*)["']/i)?.[1] ?? null,
  }
}

async function observeBrowser(
  origin: string,
  basePath: string,
  cases: Plan['browser']
) {
  const requireFromApp = createRequire(join(process.cwd(), 'package.json'))
  const { chromium } = requireFromApp(
    '@playwright/test'
  ) as typeof import('@playwright/test')
  const browser = await chromium.launch()
  const rows: Observation[] = []
  try {
    for (const { path, selector } of cases) {
      for (const javaScriptEnabled of [false, true]) {
        const context = await browser.newContext({
          javaScriptEnabled,
          serviceWorkers: 'block',
        })
        try {
          await context.route('**/*', async (route) => {
            const request = route.request()
            if (
              new URL(request.url()).origin !== origin ||
              request.method() !== 'GET'
            )
              return route.abort()
            // Chromium can follow a redirect without another route callback.
            // Fetch one hop and reject off-origin redirects before fulfillment.
            const response = await route.fetch({
              maxRedirects: 0,
              timeout: 15000,
            })
            const location = response.headers().location
            if (location && new URL(location, request.url()).origin !== origin)
              return route.abort()
            await route.fulfill({ response })
          })
          await context.routeWebSocket('**/*', (socket) => socket.close())
          const page = await context.newPage()
          let errors = 0
          page.on('pageerror', () => errors++)
          page.on('console', (message) => {
            if (
              message.type() === 'error' &&
              /hydration|hydrating|Minified React error #418/i.test(
                message.text()
              )
            )
              errors++
          })
          await page.goto(origin + basePath + path, { timeout: 15000 })
          const element = page.locator(`css=${selector}`)
          const text = await element
            .waitFor({ state: 'visible', timeout: 5000 })
            .then(
              async () => fingerprint(await element.innerText()),
              () => null
            )
          const colorScheme = await page.evaluate(
            () =>
              document
                .querySelector('meta[name="color-scheme"]')
                ?.getAttribute('content') ?? null
          )
          rows.push({
            text,
            colorScheme,
            errors,
            path: fingerprint(page.url().slice(origin.length)),
          })
        } finally {
          // Do not dispose fetch responses while late script or style requests
          // are still being fulfilled.
          await context.unrouteAll({ behavior: 'wait' })
          await context.close()
        }
      }
    }
  } finally {
    await browser.close()
  }
  return rows
}

export async function replayPagesRouter(
  inventory: PagesRouterInventory,
  distDir: string,
  port: string,
  baseline: boolean
) {
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)
    throw new Error('Provide a local server port.')
  const origin = `http://127.0.0.1:${Number(port)}`
  const plan: Plan = JSON.parse(
    readFileSync(join(__dirname, 'requests.json'), 'utf8')
  )
  const probes = probesFor(inventory, plan, distDir, baseline)
  const file = join(__dirname, 'baseline.json')
  if (baseline && existsSync(file))
    throw new Error(
      'A baseline already exists. Keep it unchanged and use --verify.'
    )
  const planId = fingerprint(JSON.stringify({ inventory, plan, probes }))
  const original: Baseline | null = baseline
    ? null
    : JSON.parse(readFileSync(file, 'utf8'))
  const expectedLength = 2 * (probes.length + plan.browser.length)
  if (
    !baseline &&
    (original?.plan !== planId ||
      !original.buildId ||
      !Array.isArray(original.observations) ||
      original.observations.length !== expectedLength)
  )
    throw new Error(
      'The baseline does not match the original routes and request plan.'
    )
  const { basePath } = inventory
  if (basePath) localPath(basePath)
  const buildId = readFileSync(join(distDir, 'BUILD_ID'), 'utf8').trim()
  if (!buildId || /[/\\]/.test(buildId) || buildId === '.' || buildId === '..')
    throw new Error('Invalid build ID.')
  const manifest = readFileSync(
    join(distDir, 'static', buildId, '_buildManifest.js')
  )
  async function checkBuild() {
    const { response, body } = await get(
      origin,
      `${basePath}/_next/static/${encodeURIComponent(buildId)}/_buildManifest.js`
    )
    if (
      !response.ok ||
      !body.equals(manifest) ||
      readFileSync(join(distDir, 'BUILD_ID'), 'utf8').trim() !== buildId
    )
      throw new Error(
        'Local server does not match the selected build manifest. Restart it after rebuilding.'
      )
  }
  await checkBuild()
  const observations: Observation[] = []
  const changes: { sample: string; fields: string[]; status?: string }[] = []
  function record(sample: string, row: Observation) {
    if (original) {
      const before = original.observations[observations.length]
      const fields = Object.keys(row).filter((key) => row[key] !== before[key])
      if (fields.length)
        changes.push({
          sample,
          fields,
          ...(fields.includes('status')
            ? { status: `${before.status} -> ${row.status}` }
            : {}),
        })
    }
    observations.push(row)
  }
  const served = new Set<string>()
  for (const [index, probe] of probes.entries()) {
    for (const visit of ['first', 'repeat']) {
      const row = await observe(origin, basePath, probe)
      if (Number(row.status) >= 500)
        throw new Error(
          `Server error for ${probe.route} (sample ${index + 1}).`
        )
      if (
        Number(row.status) < 400 &&
        !row.slashRedirect &&
        !probe.language &&
        !probe.negative
      )
        served.add(probe.route)
      const variant = probe.language
        ? `Accept-Language: ${probe.language}${probe.cookie ? ' with conflicting locale cookie' : ''}`
        : (basePath + probe.path).split('?')[0]
      record(`${probe.route} #${index + 1} ${variant} ${visit}`, row)
    }
  }
  if (plan.browser.length) {
    const rows = await observeBrowser(origin, basePath, plan.browser)
    rows.forEach((row, i) => {
      if (baseline && (row.text === null || row.errors))
        throw new Error(
          `Browser sample ${Math.floor(i / 2) + 1} needs a visible element without page errors with JavaScript on and off.`
        )
      record(
        `browser #${Math.floor(i / 2) + 1} JS ${i % 2 ? 'on' : 'off'}`,
        row
      )
    })
  }
  await checkBuild()
  if (baseline) {
    for (const { route } of inventory.pages) {
      if (!served.has(route))
        throw new Error(`No successful baseline sample for ${route}.`)
    }
    writeFileSync(
      file,
      JSON.stringify({ plan: planId, buildId, observations }),
      { flag: 'wx', mode: 0o600 }
    )
  }
  return {
    buildId,
    baselineBuildId: original?.buildId,
    httpRequests: probes.length * 2,
    browserChecks: plan.browser.length * 2,
    changes,
  }
}
