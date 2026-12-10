import path from 'path'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'fs'
import os from 'os'
import { spawn, type ChildProcess } from 'child_process'
import { readLockfileContent, parseDevServerInfo } from '../build/lockfile'
import { getProjectDir } from '../lib/get-project-dir'
import {
  PHASE_DEVELOPMENT_SERVER,
  PRERENDER_MANIFEST,
} from '../shared/lib/constants'
import loadConfig from '../server/config'
import { printAndExit } from '../server/lib/utils'
import { bold, green, red, yellow } from '../lib/picocolors'

export type NextCheckOptions = {
  url?: string
  json?: boolean
  build?: boolean
  browser?: boolean
  all?: boolean
}

type ServerError = {
  name: string
  message: string
  stack: string | null
  timestamp: string
  route: string | null
}

type ErrorsOutput = {
  configErrors?: unknown[]
  buildErrors?: { message: string }[]
  serverErrors?: ServerError[]
  browserConnected?: boolean
  sessionErrors?: {
    url: string
    buildError: string | null
    runtimeErrors: { errorName: string; message: string }[]
  }[]
}

type RouteResult = {
  route: string
  /** The path requested for a dynamic route. */
  path?: string
  /** `null` when the request itself failed. */
  status: number | null
  /** Why the route was not requested, such as a dynamic segment. */
  skipped?: string
  errors: { name: string; message: string }[]
  /** With `--browser`: what the page warned about in the browser console. */
  warnings?: string[]
}

export type CheckResult = {
  ok: boolean
  /** `not used`: no route was given, so only the build ran. */
  devServer: 'running' | 'started' | 'not used'
  routes: RouteResult[]
  buildErrors: string[]
  configErrors: unknown[]
  /** Server errors that no checked route was rendering. */
  otherErrors: { name: string; message: string }[]
  build: 'passed' | 'failed' | 'skipped'
  /** `not found`: no browser to load the pages in. */
  browser: 'checked' | 'skipped' | 'not found'
}

const DEV_SERVER_DISCOVERY_TIMEOUT_MS = 1000
const DEV_SERVER_START_TIMEOUT_MS = 60_000
const ROUTE_TIMEOUT_MS = 60_000
const SETTLE_INTERVAL_MS = 750
const SETTLE_READS = 12
const STATIC_PARAMS_TIMEOUT_MS = 10_000
const BROWSER_TIMEOUT_MS = 20_000

/**
 * `next check [routes...]`: requests the given routes from the dev server,
 * loads each in a headless browser, reports what was recorded for each, then
 * runs a production build, which reports the compile and prerender errors of
 * every route. Uses the running dev server of the project, or starts one for
 * the duration of the check. Without a route only the build runs: requesting
 * every route from a dev server compiles them one by one, so that is opt-in
 * (`--all`).
 */
export async function nextCheck(
  options: NextCheckOptions,
  routes: string[],
  directory: string | undefined
): Promise<void> {
  const projectDir = getProjectDir(directory)
  let result: CheckResult = {
    ok: true,
    devServer: 'not used',
    routes: [],
    buildErrors: [],
    configErrors: [],
    otherErrors: [],
    build: 'skipped',
    browser: 'skipped',
  }

  if (routes.length > 0 || options.all) {
    let started: ChildProcess | undefined
    let devServerUrl = options.url
      ? parseUrl(options.url)
      : await findDevServer(projectDir)
    // A dev server that has only just started may not have written its lockfile.
    for (
      const deadline = Date.now() + DEV_SERVER_DISCOVERY_TIMEOUT_MS;
      !devServerUrl && Date.now() < deadline;

    ) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      devServerUrl = await findDevServer(projectDir)
    }

    if (!devServerUrl) {
      started = startDevServer(projectDir)
      devServerUrl = await waitForDevServer(projectDir, started)
    }

    try {
      result = await checkRoutes(
        devServerUrl,
        options.all ? undefined : routes,
        started ? 'started' : 'running',
        path.dirname(await lockfilePath(projectDir)),
        options.browser === false ? null : findBrowser(projectDir)
      )
    } finally {
      started?.kill()
    }
  }

  if (options.build === false) {
    result.build = 'skipped'
  } else {
    // The build's own output is the report: it is not captured.
    const passed = await runBuild(projectDir, !!options.json)
    result.build = passed ? 'passed' : 'failed'
    result.ok = result.ok && passed
  }

  if (options.json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    printResult(result)
  }
  process.exit(result.ok ? 0 : 1)
}

async function checkRoutes(
  devServerUrl: URL,
  /** `undefined`: every route of the app. */
  only: string[] | undefined,
  devServer: CheckResult['devServer'],
  distDir: string,
  /** `null`: not asked for. `undefined`: none found. */
  browser: string | null | undefined
): Promise<CheckResult> {
  const routes = only ?? (await listRoutes(devServerUrl))
  const request = async (pathname: string) => {
    const url = new URL(pathname, devServerUrl)
    // A path such as `//example.com` resolves to another host: only the dev
    // server is ever requested.
    if (url.origin !== devServerUrl.origin) return null
    return fetch(url, {
      headers: { Accept: 'text/html' },
      redirect: 'manual',
      signal: AbortSignal.timeout(ROUTE_TIMEOUT_MS),
    }).then(
      async (response) => {
        // Read the whole stream: errors after the shell are part of the route.
        await response.arrayBuffer().catch(() => {})
        return response.status
      },
      () => null
    )
  }

  // The dev server works out a dynamic route's `generateStaticParams` paths
  // when the route is first requested, so ask for each one once.
  const dynamicRoutes = routes.filter((route) => route.includes('['))
  for (const route of dynamicRoutes) await request(route)
  const staticPaths = await readStaticPaths(
    path.join(distDir, PRERENDER_MANIFEST),
    dynamicRoutes
  )

  // Errors recorded before the check, or by the requests above, are not this
  // check's findings.
  const before = new Set(
    (
      (dynamicRoutes.length > 0
        ? await settledErrors(devServerUrl)
        : await callTool<ErrorsOutput>(devServerUrl, 'get_errors')
      ).serverErrors ?? []
    ).map(errorKey)
  )

  const results: RouteResult[] = []
  for (const route of routes) {
    const pathname = route.includes('[') ? staticPaths.get(route) : route
    if (pathname === undefined) {
      results.push({
        route,
        status: null,
        skipped: 'no generateStaticParams. Pass a path: next check /blog/hello',
        errors: [],
      })
      continue
    }
    // One at a time, so the errors of one request are not attributed to another.
    const status = await request(pathname)
    results.push(
      pathname === route
        ? { route, status, errors: [] }
        : { route, path: pathname, status, errors: [] }
    )
  }

  if (browser) {
    // After the server's own findings have settled, so that what a page load
    // adds is the browser's.
    await settledErrors(devServerUrl)
    for (const result of results) {
      if (result.skipped !== undefined || result.status === null) continue
      Object.assign(
        result,
        await checkInBrowser(
          browser,
          devServerUrl,
          result.path ?? result.route,
          path.join(distDir, 'logs', 'next-development.log')
        )
      )
    }
  }

  const errors = await settledErrors(devServerUrl)
  const otherErrors: CheckResult['otherErrors'] = []
  // The browser's request renders the route a second time, and the overlay
  // shows server errors too: one finding is reported once.
  const add = (list: CheckResult['otherErrors'], entry: (typeof list)[0]) => {
    if (!list.some((e) => e.message === entry.message)) list.push(entry)
  }
  for (const result of results) {
    for (const entry of result.errors.splice(0)) add(result.errors, entry)
  }
  for (const error of errors.serverErrors ?? []) {
    if (before.has(errorKey(error))) continue
    const entry = { name: error.name, message: error.message }
    // A path given for a dynamic route: its errors carry the route's pattern.
    const owner =
      results.find((r) => r.route === error.route) ??
      results.find(
        (r) => error.route !== null && matchesPattern(error.route, r.route)
      )
    add(owner ? owner.errors : otherErrors, entry)
  }

  const buildErrors = (errors.buildErrors ?? []).map((e) => e.message)
  const configErrors = errors.configErrors ?? []
  return {
    ok:
      buildErrors.length === 0 &&
      otherErrors.length === 0 &&
      results.every(
        (r) =>
          r.skipped !== undefined ||
          (r.errors.length === 0 && r.status !== null && r.status < 500)
      ),
    devServer,
    routes: results,
    buildErrors,
    configErrors,
    otherErrors,
    build: 'skipped',
    browser: browser === null ? 'skipped' : browser ? 'checked' : 'not found',
  }
}

/** Whether `pathname` is a path of the dynamic route `pattern`. */
function matchesPattern(pattern: string, pathname: string): boolean {
  if (!pattern.includes('[')) return false
  const source = pattern
    .split('/')
    .map((segment) =>
      /^\[\[\.\.\..+\]\]$/.test(segment)
        ? '.*'
        : /^\[\.\.\..+\]$/.test(segment)
          ? '.+'
          : /^\[.+\]$/.test(segment)
            ? '[^/]+'
            : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    )
    .join('/')
  return new RegExp(`^${source}/?$`).test(pathname.split(/[?#]/)[0])
}

const errorKey = (error: ServerError) => `${error.timestamp} ${error.message}`

/**
 * Dev validation of a route finishes after its response, and nothing says
 * when: reads until two reads in a row agree.
 */
async function settledErrors(devServerUrl: URL): Promise<ErrorsOutput> {
  let errors = await callTool<ErrorsOutput>(devServerUrl, 'get_errors')
  for (let i = 0; i < SETTLE_READS; i++) {
    await new Promise((resolve) => setTimeout(resolve, SETTLE_INTERVAL_MS))
    const next = await callTool<ErrorsOutput>(devServerUrl, 'get_errors')
    const settled =
      (next.serverErrors ?? []).length === (errors.serverErrors ?? []).length
    errors = next
    if (settled && i > 0) break
  }
  return errors
}

/**
 * Loads one path in a headless browser and returns what only a browser
 * shows: the errors of the dev overlay (hydration, client errors) and the
 * console warnings the dev server logged for the page.
 */
async function checkInBrowser(
  browser: string,
  devServerUrl: URL,
  pathname: string,
  logFile: string
): Promise<Pick<RouteResult, 'errors' | 'warnings'>> {
  const logOffset = existsSync(logFile) ? statSync(logFile).size : 0
  const profile = mkdtempSync(path.join(os.tmpdir(), 'next-check-'))
  const child = spawn(
    browser,
    [
      // Not `--headless=new`: a headless shell only knows this form.
      '--headless',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      // A throwaway profile: never ask the OS keychain for a password store.
      '--use-mock-keychain',
      '--password-store=basic',
      `--user-data-dir=${profile}`,
      // Chromium's sandbox does not start in most containers and CI runners,
      // which is why Playwright launches without it too. The only pages
      // loaded are the project's own, from its dev server.
      ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
      new URL(pathname, devServerUrl).href,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  )
  const exited = new Promise((resolve) => child.once('exit', resolve))
  // Kept to say why the browser did not start. Reading also drains the pipe.
  let browserOutput = ''
  child.stderr?.on('data', (chunk) => {
    browserOutput = (browserOutput + chunk).slice(-2000)
  })
  child.once('error', (error) => {
    browserOutput = error.message
  })

  const errors: RouteResult['errors'] = []
  let connected = false
  let previous = ''
  let unchanged = 0
  const deadline = Date.now() + BROWSER_TIMEOUT_MS
  try {
    // The page reports to the dev server after it has loaded, and nothing
    // says when it is done: read until the findings stop changing.
    while (Date.now() < deadline && unchanged < 3) {
      await new Promise((resolve) => setTimeout(resolve, 300))
      const state = await callTool<ErrorsOutput>(devServerUrl, 'get_errors')
      connected ||= state.browserConnected === true
      if (!connected) continue
      const session = (state.sessionErrors ?? []).filter(
        (e) => e.url.split(/[?#]/)[0] === pathname
      )
      const current =
        JSON.stringify(session) +
        (existsSync(logFile) ? statSync(logFile).size : 0)
      unchanged = current === previous ? unchanged + 1 : 0
      previous = current
      errors.length = 0
      for (const { buildError, runtimeErrors } of session) {
        if (buildError)
          errors.push({ name: 'Build error', message: buildError })
        for (const e of runtimeErrors) {
          errors.push({ name: e.errorName, message: e.message })
        }
      }
    }
  } finally {
    child.kill()
    await exited
    rmSync(profile, { recursive: true, force: true })
  }
  if (!connected) {
    const reason = browserOutput.trim().split('\n').pop()
    return {
      errors: [
        {
          name: 'Error',
          message: `The page did not load in the browser.${reason ? ` ${reason}` : ''}`,
        },
      ],
      warnings: [],
    }
  }

  const warnings = new Set<string>()
  if (existsSync(logFile)) {
    for (const line of readFileSync(logFile, 'utf8')
      .slice(logOffset)
      .split('\n')) {
      try {
        const row = JSON.parse(line)
        if (row.source === 'Browser' && row.level === 'WARN') {
          warnings.add(String(row.message))
        }
      } catch {}
    }
  }
  return { errors, warnings: [...warnings] }
}

/**
 * The browser pages are loaded in: `CHROME_PATH`, the Chromium of the
 * project's Playwright, or an installed Chrome.
 */
function findBrowser(projectDir: string): string | undefined {
  const candidates: (string | undefined)[] = [process.env.CHROME_PATH]
  for (const name of ['playwright-core', 'playwright', '@playwright/test']) {
    try {
      candidates.push(
        require(
          require.resolve(name, { paths: [projectDir] })
        ).chromium.executablePath()
      )
    } catch {}
  }
  candidates.push(
    ...playwrightBrowsers(),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  )
  return candidates.find((file) => file && existsSync(file))
}

const BROWSER_EXECUTABLES = new Set(
  [
    'chrome',
    'Chromium',
    'Google Chrome for Testing',
    'headless_shell',
    'chrome-headless-shell',
  ].flatMap((name) => [name, `${name}.exe`])
)

/**
 * The Chromium builds `playwright install` downloaded, newest first, a full
 * browser before a headless shell. Read from Playwright's browser folder, so
 * it does not depend on the version of Playwright the project has.
 */
function playwrightBrowsers(): string[] {
  const home = os.homedir()
  const folders = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(home, '.cache', 'ms-playwright'),
    path.join(home, 'Library', 'Caches', 'ms-playwright'),
    process.env.LOCALAPPDATA &&
      path.join(process.env.LOCALAPPDATA, 'ms-playwright'),
    '/ms-playwright',
  ]
  const executableIn = (dir: string, depth: number): string | undefined => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return undefined
    }
    const file = entries.find(
      (e) => e.isFile() && BROWSER_EXECUTABLES.has(e.name)
    )
    if (file) return path.join(dir, file.name)
    if (depth === 0) return undefined
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const found = executableIn(path.join(dir, entry.name), depth - 1)
      if (found) return found
    }
    return undefined
  }
  const revision = (name: string) => Number(name.split('-').pop()) || 0
  const found: string[] = []
  for (const folder of folders) {
    if (!folder) continue
    let names: string[]
    try {
      names = readdirSync(folder)
    } catch {
      continue
    }
    for (const prefix of ['chromium-', 'chromium_headless_shell-']) {
      for (const name of names
        .filter((n) => n.startsWith(prefix))
        .sort((x, y) => revision(y) - revision(x))) {
        const executable = executableIn(path.join(folder, name), 5)
        if (executable) found.push(executable)
      }
    }
  }
  return found
}

/**
 * The first `generateStaticParams` (or `getStaticPaths`) path of each dynamic
 * route, from the manifest the dev server writes them to. A route without
 * one never appears there, so this waits for the others and then gives up.
 */
async function readStaticPaths(
  prerenderManifestPath: string,
  dynamicRoutes: string[]
): Promise<Map<string, string>> {
  const found = new Map<string, string>()
  const deadline = Date.now() + STATIC_PARAMS_TIMEOUT_MS
  let unchanged = 0
  while (found.size < dynamicRoutes.length && Date.now() < deadline) {
    const size = found.size
    try {
      const manifest: {
        routes: Record<string, unknown>
        dynamicRoutes: Record<string, { routeRegex: string }>
      } = JSON.parse(readFileSync(prerenderManifestPath, 'utf8'))
      for (const route of dynamicRoutes) {
        const entry = manifest.dynamicRoutes[route]
        if (!entry || found.has(route)) continue
        const matcher = new RegExp(entry.routeRegex)
        const pathname = Object.keys(manifest.routes).find(
          (p) => !p.includes('[') && matcher.test(p)
        )
        if (pathname) found.set(route, pathname)
      }
    } catch {}
    // Routes without static params are the common case: stop soon after the
    // last one that had them turned up.
    unchanged = found.size === size ? unchanged + 1 : 0
    if (unchanged >= 12) break
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  return found
}

async function listRoutes(devServerUrl: URL): Promise<string[]> {
  const { appRouter = [], pagesRouter = [] } = await callTool<{
    appRouter?: string[]
    pagesRouter?: string[]
  }>(devServerUrl, 'get_routes')
  // Route handlers and API routes are requests with their own inputs: a GET
  // without them says little, so only pages are checked.
  return [...new Set([...appRouter, ...pagesRouter])]
    .filter((route) => !route.startsWith('/api/') && route !== '/api')
    .sort()
}

/** Calls a tool of the dev server's MCP endpoint and parses its JSON text result. */
async function callTool<T>(devServerUrl: URL, name: string): Promise<T> {
  const response = await fetch(new URL('/_next/mcp', devServerUrl), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: `next-check-${name}`,
      method: 'tools/call',
      params: { name, arguments: {} },
    }),
  }).catch((error) =>
    printAndExit(
      `Could not reach the dev server at ${devServerUrl.origin}: ${error.message}`
    )
  )
  const text = await response.text()
  const data = text.match(/data: ({.*})/s)?.[1] ?? text
  try {
    const result = JSON.parse(JSON.parse(data).result.content[0].text)
    if (typeof result?.error === 'string' && !('serverErrors' in result)) {
      return printAndExit(`The dev server's ${name} failed: ${result.error}`)
    }
    return result
  } catch {
    return printAndExit(
      `The dev server at ${devServerUrl.origin} did not answer ${name}. next check needs the dev server of the same Next.js version.`
    )
  }
}

async function lockfilePath(projectDir: string) {
  const config = await loadConfig(PHASE_DEVELOPMENT_SERVER, projectDir)
  return path.join(projectDir, config.distDir, 'lock')
}

async function findDevServer(projectDir: string): Promise<URL | undefined> {
  const content = readLockfileContent(await lockfilePath(projectDir))
  const info = content ? parseDevServerInfo(content) : undefined
  if (!info || typeof info.appUrl !== 'string') return undefined
  // A crashed server can leave a readable file after the OS releases its lock.
  if (typeof info.pid === 'number') {
    try {
      process.kill(info.pid, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') return undefined
    }
  }
  return parseUrl(info.appUrl)
}

function startDevServer(projectDir: string): ChildProcess {
  // Port 0: any free port, so the check never collides with another server.
  // Loopback only: the server exists for this check, not for the network.
  return spawn(
    process.execPath,
    [process.argv[1], 'dev', projectDir, '--port', '0', '-H', '127.0.0.1'],
    { stdio: ['ignore', 'pipe', 'pipe'], env: process.env }
  )
}

async function waitForDevServer(
  projectDir: string,
  child: ChildProcess
): Promise<URL> {
  const deadline = Date.now() + DEV_SERVER_START_TIMEOUT_MS
  let exited = false
  // Kept to show why the dev server did not start. Reading also drains the pipes.
  let output = ''
  child.stdout?.on('data', (chunk) => (output += chunk))
  child.stderr?.on('data', (chunk) => (output += chunk))
  child.once('exit', () => (exited = true))
  while (Date.now() < deadline && !exited) {
    const url = await findDevServer(projectDir)
    // The lockfile is written before the server accepts connections.
    if (
      url &&
      (await fetch(new URL('/_next/mcp', url), { method: 'HEAD' }).then(
        () => true,
        () => false
      ))
    ) {
      return url
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  child.kill()
  return printAndExit(
    `next check could not start a dev server.\n\n${output.trim()}`
  )
}

function runBuild(projectDir: string, quiet: boolean): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [process.argv[1], 'build', projectDir],
      {
        // With --json, stdout is the result: the build's output goes to stderr.
        stdio: quiet ? ['ignore', process.stderr, process.stderr] : 'inherit',
        env: process.env,
      }
    )
    child.once('exit', (code) => resolve(code === 0))
    child.once('error', () => resolve(false))
  })
}

function parseUrl(value: string): URL {
  try {
    const url = new URL(value)
    if (url.protocol === 'http:' || url.protocol === 'https:') return url
  } catch {}
  return printAndExit(
    `Invalid dev server URL "${value}". Pass a valid HTTP or HTTPS URL.`
  )
}

const label = (r: RouteResult) =>
  r.path === undefined ? r.route : `${r.route} (${r.path})`

function printResult(result: CheckResult) {
  const line = (mark: string, text: string) => console.log(`${mark} ${text}`)
  console.log(bold('\nnext check'))
  for (const r of result.routes) {
    if (r.skipped !== undefined) {
      line(yellow('-'), `${r.route}  skipped, ${r.skipped}`)
    } else if (r.errors.length === 0 && r.status !== null && r.status < 500) {
      line(green('✓'), `${label(r)}  ${r.status}`)
      for (const w of r.warnings ?? []) console.log(`    Warning: ${w}`)
    } else {
      line(red('✗'), `${label(r)}  ${r.status ?? 'request failed'}`)
      for (const e of r.errors) console.log(`    ${e.name}: ${e.message}`)
      for (const w of r.warnings ?? []) console.log(`    Warning: ${w}`)
    }
  }
  for (const message of result.buildErrors)
    line(red('✗'), `build error\n${message}`)
  for (const e of result.otherErrors) line(red('✗'), `${e.name}: ${e.message}`)
  if (result.configErrors.length > 0) {
    line(yellow('-'), `${result.configErrors.length} next.config warning(s)`)
  }
  line(
    result.build === 'failed'
      ? red('✗')
      : result.build === 'passed'
        ? green('✓')
        : yellow('-'),
    `next build ${result.build}`
  )
  console.log(
    result.ok
      ? green('\nNo errors found.')
      : red('\nErrors found. Fix them and run next check again.')
  )
  if (result.browser === 'not found') {
    console.log(
      'No browser found: hydration and client errors were not checked. Install Chrome or set CHROME_PATH.'
    )
  }
  if (result.build === 'skipped') {
    console.log(
      'Build skipped. Run next build to check the whole app before you finish.'
    )
  }
}
