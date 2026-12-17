import path from 'path'
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
} from 'fs'
import os from 'os'
import { randomBytes } from 'node:crypto'
import { spawn, type ChildProcess } from 'child_process'
import { NEXT_REQUEST_ID_HEADER } from '../client/components/app-router-headers'
import type { DevValidationStatus } from '../server/mcp/tools/next-instance-error-state'
import { readLockfileContent, parseDevServerInfo } from '../build/lockfile'
import { getProjectDir } from '../lib/get-project-dir'
import {
  PHASE_DEVELOPMENT_SERVER,
  PRERENDER_MANIFEST,
} from '../shared/lib/constants'
import loadConfig from '../server/config'
import type { FormattedErrorsOutput } from '../server/mcp/tools/utils/format-errors'
import { parseBundlerArgs } from '../lib/bundler'
import { printAndExit } from '../server/lib/utils'
import { bold, green, red, yellow } from '../lib/picocolors'

export type NextCheckOptions = {
  url?: string
  json?: boolean
  browser?: boolean
  all?: boolean
}

type ServerError = {
  name: string
  message: string
  stack: string | null
  /** When the dev server recorded it, as an ISO date. */
  timestamp: string
  route: string | null
  requestId?: string
}

type ConfigErrors = FormattedErrorsOutput['configErrors']

type ErrorsOutput = {
  configErrors?: ConfigErrors
  buildErrors?: { message: string }[]
  serverErrors?: ServerError[]
  browserConnected?: boolean
  validation?: Record<string, DevValidationStatus>
  sessionErrors?: FormattedErrorsOutput['sessionErrors']
  /** Pages whose document has finished loading. Absent on older dev servers. */
  loadedPages?: string[]
}

type CheckError = {
  name: string
  message: string
  /** Source-mapped stack when the dev server provides it. */
  stack?: string
}

type RouteRendering = 'static' | 'partial-prerender' | 'dynamic'

type RouteInfoOutput = {
  routes?: {
    pathname: string
    route: string | null
    rendering: RouteRendering
    /** When the dev server recorded it, as an ISO date. */
    timestamp: string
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
  /** Where the route redirected to. The destination is not checked. */
  redirect?: string
  /**
   * The route that rendered the path, when it is not the one the path names:
   * a rewrite or the proxy sent the request there.
   */
  servedBy?: string
  errors: CheckError[]
  validation?: DevValidationStatus
  /**
   * How the page rendered, in the terms of the `next build` route table.
   * Absent when the dev server could not classify the render.
   */
  rendering?: RouteRendering
  /** With `--browser`: what the page warned about in the browser console. */
  warnings?: string[]
}

export type CheckResult = {
  ok: boolean
  devServer: 'running' | 'started'
  routes: RouteResult[]
  buildErrors: string[]
  configErrors: ConfigErrors
  /** Server errors that no checked route was rendering. */
  otherErrors: CheckError[]
  /** `not found`: no browser to load the pages in. */
  browser: 'checked' | 'skipped' | 'not found'
  /**
   * How many errors and warnings the browser pass returned, when it ran.
   * The overlay shows server errors too, so this is an upper bound on what
   * only a browser shows; `0` means the browser added nothing.
   */
  browserFindings?: number
  /** How long the browser pass took, in milliseconds, when it ran. */
  browserMs?: number
  /** The app's other pages, which this check did not request. */
  notChecked: string[]
}

const DEV_SERVER_DISCOVERY_TIMEOUT_MS = 1000
const DEV_SERVER_START_TIMEOUT_MS = 60_000
const ROUTE_TIMEOUT_MS = 60_000
// Nine seconds at most, read often: the wait ends on a signal, not on a fixed time.
const SETTLE_INTERVAL_MS = 250
const SETTLE_READS = 36
const STATIC_PARAMS_TIMEOUT_MS = 10_000
const BROWSER_TIMEOUT_MS = 20_000
// Pages loaded in the browser at the same time: a route that waits on data
// then costs the wait once per group, not once per route.
const BROWSER_PAGES = 4

const NOT_CHECKED_SHOWN = 8

// The docs that ship with the installed version, which an agent can read
// offline. Each next step names the page it comes from.
const DOCS = 'node_modules/next/dist/docs/app'
const BROWSER_DOC = `${DOCS}/guides/ai-agents/index.md`
const INSTANT_DOC = `${DOCS}/guides/testing/playwright.md`
const CACHE_DOC = `${DOCS}/api-reference/directives/use-cache.md`

const BUILD_DOC = `${DOCS}/api-reference/cli/next.md`

// What works on next dev and what only a build shows. The same list, with
// the reason for each line, is in the CLI docs under next check.
const BUILD_REMINDER = `While developing, stay on next dev: next check for errors and how a route renders, a browser for interactions and layout, a second request to see what "use cache" caches, instant() for navigations with Cache Components. Run next build once at the end, after the last change, for what only a build shows: the project-wide type check, every route prerendered, and production-only behavior such as link prefetching (next start). A build after each change or check is not needed. See ${BUILD_DOC}`

/**
 * `next check [paths...]`: requests the given paths from the dev server,
 * loads each in a headless browser and reports what was recorded for each.
 * Uses the running dev server of the project, or starts one for the duration
 * of the check. The result ends with what was left out and what to do next:
 * the app's other routes and what a check does not cover. A clean result does
 * not mention building, so it is not read as a cue to build: the one final
 * build is asked for where no route is given and in AGENTS.md.
 * Requesting every route from a dev server compiles them one by one,
 * so that is opt-in (`--all`).
 */
export async function nextCheck(
  options: NextCheckOptions,
  routes: string[],
  directory: string | undefined
): Promise<void> {
  if (routes.length === 0 && !options.all) {
    return printAndExit(
      `Pass the routes your change can affect, in one command, such as next check /dashboard /settings. ${BUILD_REMINDER}`
    )
  }
  const projectDir = getProjectDir(directory)
  // A signal, such as the one a timeout sends, ends the process without its
  // `exit` listeners, which stop the dev server and the browsers started here.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => process.exit(signal === 'SIGINT' ? 130 : 143))
  }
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
    const child = startDevServer(
      projectDir,
      (await projectConfig(projectDir)).webpack
    )
    started = child
    // An error or a signal ends the process without running the `finally`
    // below.
    process.once('exit', () => child.kill())
    devServerUrl = await waitForDevServer(projectDir, started)
  }

  let result: CheckResult
  try {
    result = await checkRoutes(
      devServerUrl,
      options.all ? undefined : routes,
      started ? 'started' : 'running',
      path.dirname(await lockfilePath(projectDir)),
      options.browser === false ? null : findBrowser(projectDir),
      (await projectConfig(projectDir)).basePath
    )
  } finally {
    started?.kill()
  }

  if (options.json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    printResult(
      result,
      [
        'next check',
        options.all ? '--all' : routes.join(' '),
        directory,
        options.url && `--url ${options.url}`,
      ]
        .filter(Boolean)
        .join(' ')
    )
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
  browser: string | null | undefined,
  /** The app's `basePath`: routes are named without it. */
  basePath = ''
): Promise<CheckResult> {
  const appRoutes = await listRoutes(devServerUrl)
  const routes = only ?? appRoutes
  // The results that answered with a page, which a browser can load.
  const documents = new Set<RouteResult>()
  const request = async (pathname: string, requestId?: string) => {
    const url = new URL(basePath + pathname, devServerUrl)
    // A path such as `//example.com` resolves to another host: only the dev
    // server is ever requested.
    if (url.origin !== devServerUrl.origin) return null
    return fetch(url, {
      headers: {
        Accept: 'text/html',
        ...(requestId && { [NEXT_REQUEST_ID_HEADER]: requestId }),
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(ROUTE_TIMEOUT_MS),
    }).then(
      async (response) => {
        // Read the whole stream: errors after the shell are part of the route.
        const complete = await response.arrayBuffer().then(
          () => true,
          () => false
        )
        const location =
          response.status >= 300 && response.status < 400
            ? response.headers.get('location')
            : null
        // A route handler or a metadata file such as /favicon.ico answers
        // with something else: there is no page to load in a browser.
        const document = (response.headers.get('content-type') ?? '').includes(
          'text/html'
        )
        return { status: response.status, location, complete, document }
      },
      () => null
    )
  }

  // The dev server works out a dynamic route's `generateStaticParams` paths
  // when the route is first requested, so ask for each one once.
  const dynamicRoutes = routes.filter((route) => route.includes('['))
  // How each of those requests answered: a failure there is why a route has
  // no path to check, which is not the same as a route without static params.
  const discovery = new Map<string, number | undefined>()
  for (const route of dynamicRoutes) {
    discovery.set(route, (await request(route))?.status)
  }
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
  const requests: {
    result: RouteResult
    started: number
    requestId: string
  }[] = []
  for (const route of routes) {
    const pathname = route.includes('[') ? staticPaths.get(route) : route
    if (pathname === undefined) {
      results.push({
        route,
        status: null,
        // Requested as its pattern, a healthy page can fail on a made-up
        // param, so this is said and not counted as the route's error.
        skipped:
          (discovery.get(route) ?? 0) >= 500
            ? `requesting it to find its generateStaticParams paths answered ${discovery.get(route)}, so there is no path to check. Pass a path: next check /blog/hello`
            : 'no generateStaticParams. Pass a path: next check /blog/hello',
        errors: [],
      })
      continue
    }
    // One at a time, so the errors of one request are not attributed to another.
    const started = Date.now()
    const requestId = randomBytes(4).toString('hex')
    let requested = pathname
    let response = await request(requested, requestId)
    // `trailingSlash` redirects a path to the same page with or without its
    // final slash: that is still this route, so it is followed.
    if (response?.location) {
      const to = new URL(response.location, devServerUrl)
      if (
        to.origin === devServerUrl.origin &&
        pathnameOf(to.pathname) === pathnameOf(basePath + pathname)
      ) {
        requested = to.pathname.slice(basePath.length) + to.search
        response = await request(requested, requestId)
      }
    }
    const result: RouteResult = {
      route,
      status: response?.status ?? null,
      errors: [],
    }
    if (requested !== route) result.path = requested
    // A route that never finished sending is not a page that rendered.
    if (response && !response.complete) {
      result.errors.push({
        name: 'Error',
        message: `The response did not finish: the route was still sending after ${ROUTE_TIMEOUT_MS / 1000} s, or the connection closed.`,
      })
    }
    // A redirect answers without rendering the route: say where it went
    // instead of reporting a page nobody looked at as passed.
    if (response?.location) result.redirect = response.location
    else if (response?.document) documents.add(result)
    // A 404 for a path no route of the app serves is a mistyped path, not a
    // page that rendered. A route that answers 404 itself is its own result.
    if (
      response?.status === 404 &&
      // Route handlers are not in the list of pages.
      !pathname.startsWith('/api') &&
      !appRoutes.some(
        (appRoute) =>
          appRoute === pathnameOf(pathname) ||
          matchesPattern(appRoute, pathname)
      )
    ) {
      result.errors.push({
        name: 'Error',
        message: 'The app has no page at this path.',
      })
    }
    results.push(result)
    requests.push({ result, started, requestId })
  }

  const validationRequestIds = requests.map(({ requestId }) => requestId)
  let browserFindings = 0
  let browserMs = 0
  if (browser) {
    // After the server's own findings have settled, so that what a page load
    // adds is the browser's.
    await settledErrors(devServerUrl, validationRequestIds)
    const browserStarted = Date.now()
    const browserPath = browser
    const logFile = path.join(distDir, 'logs', 'next-development.log')
    // A redirect would load another page under this route's name.
    const pages = results.filter(
      (result) =>
        result.skipped === undefined &&
        result.status !== null &&
        result.redirect === undefined &&
        documents.has(result)
    )
    const load = (group: RouteResult[]) =>
      checkInBrowser(
        browserPath,
        devServerUrl,
        group.map((result) => basePath + (result.path ?? result.route)),
        logFile
      )
    const assign = (
      result: RouteResult,
      found: Pick<RouteResult, 'errors' | 'warnings'>
    ) => {
      browserFindings += found.errors.length + (found.warnings?.length ?? 0)
      // What the request itself found, such as a path no route serves or a
      // response that never finished, is not something the overlay repeats.
      const known = new Set(found.errors.map((e) => e.message))
      Object.assign(result, {
        ...found,
        errors: [
          ...result.errors.filter((e) => !known.has(e.message)),
          ...found.errors,
        ],
      })
    }
    // A page's findings are matched by its pathname, so two paths of one
    // pathname, such as the same page with two queries, never load together.
    const pageOf = (result: RouteResult) =>
      pathnameOf(result.path ?? result.route)
    const groups: RouteResult[][] = []
    for (const page of pages) {
      const last = groups[groups.length - 1]
      if (
        last &&
        last.length < BROWSER_PAGES &&
        !last.some((other) => pageOf(other) === pageOf(page))
      ) {
        last.push(page)
      } else {
        groups.push([page])
      }
    }
    for (const group of groups) {
      const found = group.length > 1 ? await load(group) : undefined
      // The dev server's log does not say which page a console warning came
      // from, and an older dev server does not say which page has loaded:
      // then the pages are loaded one at a time.
      if (found === undefined || found.warnings.length > 0 || !found.perPage) {
        for (const result of group) {
          const single = await load([result])
          assign(result, {
            errors: single.errors[0],
            warnings: [...single.warnings, ...single.notLoaded[0]],
          })
        }
      } else {
        group.forEach((result, index) =>
          assign(result, {
            errors: found.errors[index],
            warnings: found.notLoaded[index],
          })
        )
      }
    }
    browserMs = Date.now() - browserStarted
  }

  const errors = await settledErrors(
    devServerUrl,
    validationRequestIds,
    !browser
  )
  for (const { result, requestId } of requests) {
    if (
      result.redirect === undefined &&
      result.status !== null &&
      result.status < 500
    ) {
      result.validation = errors.validation?.[requestId]
    }
  }
  const otherErrors: CheckResult['otherErrors'] = []
  // The browser's request renders the route a second time, and the overlay
  // shows server errors too: one finding is reported once.
  const add = (list: CheckResult['otherErrors'], entry: (typeof list)[0]) => {
    const existing = list.find((e) => e.message === entry.message)
    if (!existing) list.push(entry)
    else if (entry.stack) existing.stack = entry.stack
  }
  for (const result of results) {
    for (const entry of result.errors.splice(0)) add(result.errors, entry)
  }
  // The errors that name their request first: an error that does not is then
  // matched against what its route's requests already hold.
  const ofRequest = (error: ServerError) =>
    requests.some((r) => r.requestId === error.requestId)
  const serverErrors = [...(errors.serverErrors ?? [])].sort(
    (a, b) => Number(ofRequest(b)) - Number(ofRequest(a))
  )
  for (const error of serverErrors) {
    if (before.has(errorKey(error))) continue
    const entry = {
      name: error.name,
      message: error.message,
      ...(error.stack && { stack: error.stack }),
    }
    // A path given for a dynamic route: its errors carry the route's pattern.
    // A rewritten path: its errors carry the route it was rewritten to, which
    // matches nothing that was asked for, so they go to the request that was
    // being served when they were recorded.
    // Several checked paths can be paths of one dynamic route: the error
    // then belongs to the one that already reported it, or to the request
    // that was being served when it was recorded.
    const recorded = Date.parse(error.timestamp)
    const ofRoute = requests.filter((r) => {
      // A path given with a query or a final slash: the error carries the
      // route alone.
      const asked = pathnameOf(r.result.path ?? r.result.route)
      return (
        r.result.route === error.route ||
        asked === error.route ||
        (error.route !== null &&
          (matchesPattern(error.route, r.result.route) ||
            matchesPattern(error.route, asked)))
      )
    })
    const owner =
      requests.find((r) => r.requestId === error.requestId)?.result ??
      (
        ofRoute.find((r) =>
          r.result.errors.some((e) => e.message === error.message)
        ) ??
        ofRoute.findLast((r) => r.started <= recorded) ??
        ofRoute[0]
      )?.result ??
      (error.route !== null
        ? requests.findLast((r) => r.started <= recorded)?.result
        : undefined)
    add(owner ? owner.errors : otherErrors, entry)
  }

  // How each page rendered. It is recorded when validation starts, before the
  // errors above settle, and only a render of this check counts: an entry from
  // before the request says nothing about the code as it is now.
  const { routes: renderings = [] } = await callTool<RouteInfoOutput>(
    devServerUrl,
    'get_route_info'
  )
  for (const { result, started } of requests) {
    // A response that failed is not a rendering of the page.
    if (
      result.redirect !== undefined ||
      result.status === null ||
      result.status >= 500
    )
      continue
    const pathname = (result.path ?? result.route).split(/[?#]/)[0]
    const entry = renderings.find(
      (r) =>
        (r.pathname === pathname || r.pathname === basePath + pathname) &&
        Date.parse(r.timestamp) >= started
    )
    if (entry) {
      result.rendering = entry.rendering
      if (
        entry.route &&
        // The not-found page is no route of the app.
        appRoutes.includes(entry.route) &&
        entry.route !== pathname &&
        !matchesPattern(entry.route, pathname)
      )
        result.servedBy = entry.route
    }
  }

  const buildErrors = (errors.buildErrors ?? []).map((e) => e.message)
  const configErrors = errors.configErrors ?? []
  // A path given for a dynamic route covers the route's pattern.
  const notChecked = only
    ? appRoutes.filter(
        (route) =>
          !only.some(
            (asked) =>
              pathnameOf(asked) === route || matchesPattern(route, asked)
          ) &&
          // A path that a rewrite or the proxy sent to this route checked it.
          !results.some((r) => r.servedBy === route)
      )
    : []
  return {
    ok:
      buildErrors.length === 0 &&
      otherErrors.length === 0 &&
      results.every(
        (r) =>
          r.skipped !== undefined ||
          (r.errors.length === 0 &&
            r.validation !== 'failed' &&
            r.validation !== 'pending' &&
            r.status !== null &&
            r.status < 500)
      ),
    devServer,
    routes: results,
    buildErrors,
    configErrors,
    notChecked,
    otherErrors,
    browser: browser === null ? 'skipped' : browser ? 'checked' : 'not found',
    ...(browser && { browserFindings, browserMs }),
  }
}

/** Whether `pathname` is a path of the dynamic route `pattern`. */
/** `/dashboard/?tab=1` and `/dashboard` are the same page. */
const pathnameOf = (asked: string) =>
  asked.split(/[?#]/)[0].replace(/(?<=.)\/$/, '')

function matchesPattern(pattern: string, pathname: string): boolean {
  if (!pattern.includes('[')) return false
  const source = pattern
    .split('/')
    .slice(1)
    .map((segment) =>
      // An optional catch-all also matches the path without it.
      /^\[\[\.\.\..+\]\]$/.test(segment)
        ? '(?:/.*)?'
        : '/' +
          (/^\[\.\.\..+\]$/.test(segment)
            ? '.+'
            : /^\[.+\]$/.test(segment)
              ? '[^/]+'
              : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    )
    .join('')
  return new RegExp(`^${source}/?$`).test(pathname.split(/[?#]/)[0])
}

const errorKey = (error: ServerError) =>
  `${error.timestamp} ${error.route} ${error.requestId} ${error.message}`

/**
 * Dev validation finishes after its response. Wait for the requests still
 * validating within the settle budget. When the dev server says validation
 * has completed for every request, that is the signal the wait ends on.
 * Without it (no validation status, or a request it has none for) errors
 * from other requests get time to arrive: two reads that agree.
 */
async function settledErrors(
  devServerUrl: URL,
  validationRequestIds?: string[],
  waitForValidation = true
): Promise<ErrorsOutput> {
  const args = validationRequestIds?.length ? { validationRequestIds } : {}
  let errors = await callTool<ErrorsOutput>(devServerUrl, 'get_errors', args)
  for (let i = 0; i < SETTLE_READS; i++) {
    await new Promise((resolve) => setTimeout(resolve, SETTLE_INTERVAL_MS))
    const next = await callTool<ErrorsOutput>(devServerUrl, 'get_errors', args)
    const latest = next.serverErrors?.at(-1)
    const previous = errors.serverErrors?.at(-1)
    const settled =
      (!waitForValidation ||
        !Object.values(next.validation ?? {}).includes('pending')) &&
      (next.serverErrors ?? []).length === (errors.serverErrors ?? []).length &&
      (!latest ||
        (previous !== undefined && errorKey(latest) === errorKey(previous)))
    errors = next
    const completed =
      waitForValidation &&
      validationRequestIds !== undefined &&
      validationRequestIds.length > 0 &&
      validationRequestIds.every((id) => {
        const status = next.validation?.[id]
        return status !== undefined && status !== 'pending'
      })
    if (settled && (completed || i > 0)) break
  }
  return errors
}

/**
 * Loads the paths in headless browsers, at the same time, and returns what
 * only a browser shows: for each path the errors of the dev overlay
 * (hydration, client errors), and the console warnings the dev server logged
 * while they loaded. `perPage` is false when the dev server did not say which
 * page had loaded, so several pages could not be told apart.
 */
async function checkInBrowser(
  browser: string,
  devServerUrl: URL,
  pathnames: string[],
  logFile: string
): Promise<{
  errors: RouteResult['errors'][]
  warnings: string[]
  /** For each path, what to say when it had not finished loading in time. */
  notLoaded: string[][]
  perPage: boolean
}> {
  const logOffset = existsSync(logFile) ? statSync(logFile).size : 0
  let stopping = false
  const pages = pathnames.map((pathname) => {
    const profile = mkdtempSync(path.join(os.tmpdir(), 'next-check-'))
    // The dev server may have other tabs open on the same path, such as the
    // developer's own. A fragment never reaches the server and tells this
    // page's reports from theirs.
    const marker = `#next-check-${randomBytes(4).toString('hex')}`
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
        new URL(pathname, devServerUrl).href.split('#')[0] + marker,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    )
    const state = {
      marker,
      profile,
      child,
      exited: new Promise((resolve) => {
        child.once('exit', resolve)
        // A browser that could not be started never exits.
        child.once('error', resolve)
      }),
      // Kept to say why the browser did not start. Reading also drains the pipe.
      output: '',
      // The browser went away before it was asked to.
      died: false,
      errors: [] as RouteResult['errors'],
      loaded: false,
      previous: '',
      unchanged: 0,
    }
    child.stderr?.on('data', (chunk) => {
      state.output = (state.output + chunk).slice(-2000)
    })
    child.once('error', (error) => {
      state.output = error.message
      state.died = true
    })
    child.once('exit', () => {
      if (!stopping) state.died = true
    })
    return state
  })

  // An error or a signal ends the process without the `finally` below.
  const stopBrowsers = () => {
    for (const page of pages) {
      page.child.kill()
      try {
        rmSync(page.profile, { recursive: true, force: true })
      } catch {}
    }
  }
  process.once('exit', stopBrowsers)

  let connected = false
  let perPage = true
  let reportsLoad = false
  const deadline = Date.now() + BROWSER_TIMEOUT_MS
  try {
    // A page says when its document has finished loading: the HTML stream
    // has ended, so every Suspense boundary has its content. Hydration and
    // its errors follow, and nothing says when they are done: from then on,
    // read until the findings stop changing. A dev server that does not
    // report the load is read a little longer.
    let settledReads = 3
    while (
      Date.now() < deadline &&
      pages.some((page) => page.unchanged < settledReads)
    ) {
      await new Promise((resolve) => setTimeout(resolve, 300))
      const state = await callTool<ErrorsOutput>(devServerUrl, 'get_errors')
      connected ||= state.browserConnected === true
      if (!connected) continue
      if (state.loadedPages !== undefined) {
        settledReads = 2
        reportsLoad = true
      } else if (pages.length > 1) {
        perPage = false
        break
      }
      const logSize = existsSync(logFile) ? statSync(logFile).size : 0
      for (const page of pages) {
        page.loaded ||=
          state.loadedPages?.some((url) => url.endsWith(page.marker)) ?? false
        // Still streaming: keep what was found so far, but it is not settled.
        const streaming = state.loadedPages !== undefined && !page.loaded
        const session = (state.sessionErrors ?? []).filter((e) =>
          e.url.endsWith(page.marker)
        )
        const current = JSON.stringify(session) + logSize
        page.unchanged =
          current === page.previous && !streaming ? page.unchanged + 1 : 0
        page.previous = current
        page.errors = []
        for (const { buildError, runtimeErrors } of session) {
          if (buildError)
            page.errors.push({ name: 'Build error', message: buildError })
          for (const e of runtimeErrors) {
            const stack = e.stack
              ?.map(
                ({ methodName, file, line, column }) =>
                  `    at ${methodName} (${file}${line == null ? '' : `:${line}`}${column == null ? '' : `:${column}`})`
              )
              .join('\n')
            page.errors.push({
              name: e.errorName,
              message: e.message,
              ...(stack && { stack }),
            })
          }
        }
      }
    }
  } finally {
    stopping = true
    process.off('exit', stopBrowsers)
    await Promise.all(
      pages.map(async (page) => {
        page.child.kill()
        await page.exited
        try {
          // Chromium subprocesses can still write to the profile after the
          // main process exits.
          rmSync(page.profile, { recursive: true, force: true, maxRetries: 5 })
        } catch (error) {
          // Preserve the browser findings if profile cleanup still fails.
          console.warn(
            `Could not remove the temporary Chromium profile: ${String(error)}`
          )
        }
      })
    )
  }

  const errors = pages.map((page) => {
    // No page connected, or this page's browser went away before its page
    // loaded.
    if (connected && (page.loaded || !page.died)) return page.errors
    const reason = page.output.trim().split('\n').pop()
    return [
      {
        name: 'Error',
        message: `The page did not load in the browser.${reason ? ` ${reason}` : ''}`,
      },
    ]
  })

  const warnings = new Set<string>()
  if (connected && existsSync(logFile)) {
    // The offset is in bytes, so it is cut before the text is decoded.
    for (const line of readFrom(logFile, logOffset).split('\n')) {
      try {
        const row = JSON.parse(line)
        if (row.source === 'Browser' && row.level === 'WARN') {
          warnings.add(String(row.message))
        }
      } catch {}
    }
  }
  // A page still streaming at the time limit was not seen whole.
  const notLoaded = pages.map((page) =>
    connected && reportsLoad && !page.loaded && !page.died
      ? [
          `The page was still loading in the browser after ${BROWSER_TIMEOUT_MS / 1000} s, so its browser errors may be incomplete.`,
        ]
      : []
  )
  return { errors, warnings: [...warnings], notLoaded, perPage }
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
        // A catch-all also matches the paths of a more specific route,
        // which is the one that serves them.
        const others = Object.entries(manifest.dynamicRoutes)
          .filter(
            ([other]) =>
              other !== route &&
              !other.includes('[...') &&
              route.includes('[...')
          )
          .map(([, { routeRegex }]) => new RegExp(routeRegex))
        const pathname = Object.keys(manifest.routes).find(
          (p) =>
            !p.includes('[') &&
            matcher.test(p) &&
            !others.some((other) => other.test(p))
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
async function callTool<T>(
  devServerUrl: URL,
  name: string,
  args: Record<string, unknown> = {}
): Promise<T> {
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
      params: { name, arguments: args },
    }),
  }).catch((error) =>
    printAndExit(
      `Could not reach the dev server at ${devServerUrl.origin}: ${error.message}` +
        // Node does not trust the self-signed certificate of
        // `next dev --experimental-https`.
        (devServerUrl.protocol === 'https:'
          ? '\nThe dev server uses HTTPS, and next check cannot verify a self-signed certificate. Run next dev without --experimental-https for the check.'
          : '')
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

// The config is loaded once per project: loading it runs the application's
// config file, which can be slow or start work of its own.
type ProjectConfig = {
  lockfile: string
  basePath: string
  /** The config only loads for webpack: the project runs `next dev --webpack`. */
  webpack: boolean
}
const projectConfigs = new Map<string, Promise<ProjectConfig>>()

function projectConfig(projectDir: string): Promise<ProjectConfig> {
  let config = projectConfigs.get(projectDir)
  if (!config) {
    const load = () =>
      loadConfig(PHASE_DEVELOPMENT_SERVER, projectDir, { silent: true })
    // Sets the bundler the way `next dev` does, so that options only
    // Turbopack supports are accepted.
    parseBundlerArgs({})
    config = load()
      .then(
        (loaded) => ({ loaded, webpack: false }),
        async (error) => {
          // Turbopack was only the default: a config with an option only
          // webpack supports is loaded the way `next dev --webpack` does.
          if (process.env.TURBOPACK !== 'auto') throw error
          delete process.env.TURBOPACK
          try {
            return { loaded: await load(), webpack: true }
          } catch {
            throw error
          }
        }
      )
      .then(({ loaded, webpack }) => ({
        lockfile: path.join(projectDir, loaded.distDir, 'lock'),
        basePath: loaded.basePath ?? '',
        // A `webpack` hook with no Turbopack config is a project that runs
        // `next dev --webpack`: Turbopack does not start on it.
        webpack:
          webpack ||
          (typeof loaded.webpack === 'function' &&
            Object.keys(loaded.turbopack ?? {}).length === 0),
      }))
    projectConfigs.set(projectDir, config)
  }
  return config
}

const lockfilePath = (projectDir: string) =>
  projectConfig(projectDir).then((config) => config.lockfile)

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

/** The text a file gained after `offset`, without reading what came before. */
function readFrom(file: string, offset: number): string {
  const fd = openSync(file, 'r')
  try {
    const length = Math.max(0, fstatSync(fd).size - offset)
    const buffer = Buffer.alloc(length)
    readSync(fd, buffer, 0, length, offset)
    return buffer.toString('utf8')
  } finally {
    closeSync(fd)
  }
}

function startDevServer(projectDir: string, webpack: boolean): ChildProcess {
  // Port 0: any free port, so the check never collides with another server.
  // Loopback only: the server exists for this check, not for the network.
  return spawn(
    process.execPath,
    [
      process.argv[1],
      'dev',
      projectDir,
      '--port',
      '0',
      '-H',
      '127.0.0.1',
      ...(webpack ? ['--webpack'] : []),
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      // The Turbopack default this process set for itself, next to
      // `--webpack`, would be two bundlers to `next dev`.
      env:
        webpack && process.env.TURBOPACK === 'auto'
          ? { ...process.env, TURBOPACK: undefined }
          : process.env,
    }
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
  (r.path === undefined ? r.route : `${r.route} (${r.path})`) +
  (r.servedBy === undefined ? '' : ` (rewritten to ${r.servedBy})`)

// The symbols and names of the `next build` route table.
const RENDERINGS: Record<RouteRendering, string> = {
  static: '○ Static',
  'partial-prerender': '◐ Partial Prerender',
  dynamic: 'ƒ Dynamic',
}

const rendering = (r: RouteResult) =>
  r.rendering ? `  ${RENDERINGS[r.rendering]}` : ''

function errorText(error: CheckError): string {
  const message = `${error.name}: ${error.message}`
  if (!error.stack) return message
  if (error.stack.startsWith(message)) return error.stack.trimEnd()
  return `${message}\n${error.stack.trimEnd()}`
}

function printResult(result: CheckResult, command: string) {
  const line = (mark: string, text: string) => console.log(`${mark} ${text}`)
  console.log(bold('\nnext check'))
  for (const r of result.routes) {
    if (r.redirect !== undefined && r.errors.length === 0) {
      line(
        yellow('-'),
        `${r.route}  ${r.status} redirects to ${r.redirect}, not checked`
      )
    } else if (r.skipped !== undefined) {
      line(yellow('-'), `${r.route}  skipped, ${r.skipped}`)
    } else if (
      r.errors.length === 0 &&
      r.validation !== 'failed' &&
      r.validation !== 'pending' &&
      r.status !== null &&
      r.status < 500
    ) {
      line(green('✓'), `${label(r)}  ${r.status}${rendering(r)}`)
      for (const w of r.warnings ?? []) console.log(`    Warning: ${w}`)
    } else {
      line(
        red('✗'),
        `${label(r)}  ${r.status ?? 'request failed'}${rendering(r)}`
      )
      for (const e of r.errors) {
        console.log(errorText(e).replace(/^/gm, '    '))
      }
      for (const w of r.warnings ?? []) console.log(`    Warning: ${w}`)
    }
    if (r.validation !== undefined) {
      console.log(
        `    Cache Components validation: ${r.validation === 'pending' ? 'still running, so this route is not checked yet. Run the check again' : r.validation}`
      )
    }
  }
  for (const message of result.buildErrors)
    line(red('✗'), `build error\n${message}`)
  for (const e of result.otherErrors) line(red('✗'), errorText(e))
  for (const { message } of result.configErrors) {
    line(yellow('-'), `next.config warning: ${message}`)
  }
  if (!result.ok) {
    console.log(red(`\nErrors found. Fix them and run ${command} again.`))
    if (result.browser === 'not found') {
      console.log(
        'No browser found: hydration and client errors were not checked. Install Chrome or set CHROME_PATH.'
      )
    }
  } else {
    // Say what rendered and what was looked at: "no errors" alone reads as
    // the whole app being fine.
    const rendered = result.routes.filter(
      (r) => r.redirect === undefined && r.skipped === undefined
    )
    const clean = rendered.every((r) => !r.warnings?.length)
      ? 'without errors or warnings'
      : 'without errors'
    console.log(
      green(
        rendered.length === 0
          ? '\nNo errors found.'
          : rendered.length <= 3
            ? `\n${rendered.map(label).join(', ')} rendered ${clean}.`
            : `\n${rendered.length} routes rendered ${clean}.`
      )
    )
    const checked = ['server errors']
    if (result.routes.some((r) => r.validation !== undefined))
      checked.push('Cache Components validation')
    const notChecked = ['layout', 'interactions']
    if (result.browser === 'checked') {
      checked.push(
        `hydration and client errors in a headless browser (${Math.max(1, Math.round((result.browserMs ?? 0) / 1000))} s, --no-browser skips it)`
      )
    } else {
      notChecked.unshift(
        result.browser === 'skipped'
          ? 'hydration and client errors (--no-browser)'
          : 'hydration and client errors (no browser found: install Chrome or set CHROME_PATH)'
      )
    }
    console.log(`  Checked for: ${checked.join(', ')}.`)
    console.log(`  Not checked for: ${notChecked.join(', ')}.`)
    console.log(
      `  This is the code as it is now: run ${command} again after your next change.`
    )
  }
  if (result.notChecked.length > 0) {
    const shown = result.notChecked.slice(0, NOT_CHECKED_SHOWN)
    const more = result.notChecked.length - shown.length
    // A pattern is not a path to request: the example names pages as they are.
    const example = result.notChecked
      .filter((r) => !r.includes('['))
      .slice(0, 2)
    console.log(
      `\nNot checked: ${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}.` +
        ' Check the ones your change can affect, in one command' +
        (example.length > 0
          ? `, such as next check ${example.join(' ')}.`
          : '.')
    )
  }
  if (!result.ok) return
  console.log('\nNext:')
  console.log(
    `  Interactions, layout and focus: a check only reports errors, it does not show how a page looks or behaves. Test that on next dev, not on next start, in a browser you drive, such as Playwright. See ${BROWSER_DOC}`
  )
  if (result.routes.some((r) => r.validation !== undefined)) {
    console.log(
      `  Caching: "use cache" entries are reused on next dev too, so you can see what is cached there: request the route twice and the cached data is read once. A request sent with Cache-Control: no-cache, such as a hard reload, skips the cache. See ${CACHE_DOC}`
    )
    console.log(
      `  Instant navigation: link prefetching only runs in production, but you do not need a build to check what a navigation shows instantly: assert it on next dev with instant() from @next/playwright. See ${INSTANT_DOC}`
    )
  }
}
