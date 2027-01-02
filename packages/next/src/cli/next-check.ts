import path from 'path'
import os from 'os'
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
} from 'fs'
import { launchBrowser } from './next-check-browser'
import { withoutTerminalControls } from './next-check-terminal'
import {
  checkLayout,
  describeMoved,
  LAYOUT_WIDTHS,
  type Moved,
} from './next-check-layout'
import {
  checkInstant,
  describeInstant,
  type Instant,
} from './next-check-instant'
import {
  describePageRequests,
  printableRequests,
  readRequests,
  requestIdHeaders,
  type PageRequests,
} from './next-check-requests'
import { checkLint, describeLint, type Lint } from './next-check-lint'
import { randomBytes } from 'node:crypto'
import { spawn, spawnSync, type ChildProcess } from 'child_process'
import { stripVTControlCharacters } from 'util'
import type { DevValidationStatus } from '../server/mcp/tools/next-instance-error-state'
import { readLockfileContent, parseDevServerInfo } from '../build/lockfile'
import { getProjectDir } from '../lib/get-project-dir'
import {
  PHASE_DEVELOPMENT_SERVER,
  PRERENDER_MANIFEST,
} from '../shared/lib/constants'
import loadConfig from '../server/config'
import { defaultConfig } from '../server/config-shared'
import { interopDefault } from '../lib/interop-default'
import type { FormattedErrorsOutput } from '../server/mcp/tools/utils/format-errors'
import { parseBundlerArgs } from '../lib/bundler'
import { getSortedRoutes } from '../shared/lib/router/utils/sorted-routes'
import { compile } from 'next/dist/compiled/path-to-regexp'
import { getPathMatch } from '../shared/lib/router/utils/path-match'
import { matchHas } from '../shared/lib/router/utils/prepare-destination'
import type { RouteHas } from '../lib/load-custom-routes'
import { blockOnOutputWrites, printAndExit } from '../server/lib/utils'
import { bold, green, red, yellow } from '../lib/picocolors'

export type NextCheckOptions = {
  url?: string
  json?: boolean
  /** The window widths `layout` loads a page at, instead of its own two. */
  width?: number[]
  /** The page `instant` follows a link from, instead of `/`. */
  from?: string
  /** The cookies the paths are opened with, each `name=value`. */
  cookie?: string[]
}

/** What can be checked, each on its own with `next experimental-check <name> <paths...>`. */
export const CHECKS = {
  errors: 'errors',
  rendering: 'rendering',
  browser: 'browser',
  layout: 'layout',
  instant: 'instant',
  requests: 'requests',
  lint: 'lint',
} as const

export type CheckName = keyof typeof CHECKS

export const isCheckName = (value: string): value is CheckName =>
  Object.hasOwn(CHECKS, value)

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
  /** `browser` when only the browser reported it. */
  source?: 'browser'
}

type RouteRendering = 'static' | 'partial-prerender' | 'dynamic'

type RouteInfoOutput = {
  routes?: {
    pathname: string
    route: string | null
    rendering: RouteRendering
    /** When the dev server recorded it, as an ISO date. */
    timestamp: string
    /** When the route last called `cookies()`, as an ISO date. */
    cookiesReadAt?: string
  }[]
}

/**
 * - `passed`: the page rendered, and nothing that was checked failed.
 * - `failed`: an error was found.
 * - `not finished`: a check was still running when the result was read.
 * - `not checked`: no page was seen, such as for a redirect. It says nothing
 *   about the page that was asked for.
 */
type Outcome = 'passed' | 'failed' | 'not finished' | 'not checked'

type RouteResult = {
  route: string
  outcome?: Outcome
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
  /** Set when rendering the page called `cookies()`. */
  readsCookies?: true
  /** Set when the page was loaded in the browser. */
  browser?: true
  /** From the browser pass: what the page warned about in the console. */
  warnings?: string[]
  /** What moved while the page loaded. Absent when that was not checked. */
  layout?: Moved[]
  /** What a navigation to the page shows right away, with Cache Components. */
  instant?: Instant
  /** What the page fetched on the server. Absent when that is not recorded. */
  requests?: PageRequests
  /** Set when what moved is on a page of a route with params. */
  layoutHasParams?: true
  /** The window widths at which the page had not finished loading. */
  layoutUnsettled?: number[]
  /** Set when the page showed an error instead of its content. */
  layoutFailed?: true
}

export type CheckResult = {
  ok: boolean
  /** `not used`: only the linter ran, which needs none. */
  devServer: 'running' | 'started' | 'not used'
  routes: RouteResult[]
  buildErrors: string[]
  configErrors: ConfigErrors
  /** Server errors that belong to no request, such as one thrown by a timer. */
  otherErrors: CheckError[]
  /**
   * `not found`: no browser to load the pages in. `failed`: the browser that
   * was found did not start, which `browserError` explains.
   */
  browser: 'checked' | 'skipped' | 'not found' | 'failed' | 'no page'
  browserError?: string
  /** Set when Chromium could not start its sandbox and runs without it. */
  browserSandbox?: false
  /**
   * How many errors and warnings the browser pass returned, when it ran.
   * The overlay shows server errors too, so this is an upper bound on what
   * only a browser shows; `0` means the browser added nothing.
   */
  browserFindings?: number
  /** How long the browser pass took, in milliseconds, when it ran. */
  browserMs?: number
  /** Whether the dev server records requests, when that check ran (`experimental.requestInsights`). */
  requestsRecorded?: boolean
  /** The project's own linter. It reads every file, not only a page's. */
  lint?: Lint
  /**
   * Errors of requests this check did not make: one of an open browser, of
   * another check, or one a page made on the server. They do not fail it.
   */
  otherRequests: (CheckError & { route: string | null })[]
  /** The app's other pages, which this check did not request. */
  notChecked: string[]
}

const DEV_SERVER_START_TIMEOUT_MS = 60_000
const ROUTE_TIMEOUT_MS = 60_000
// How React marks a boundary that rendered `notFound()`: in the shell, or in
// the script that replaces a fallback once streaming has started.
const NOT_FOUND_IN_HTML =
  /(?:data-dgst=|\$RX\("B:[^"]*",)"NEXT_HTTP_ERROR_FALLBACK;404"/
// Lowercase, as a rewrite's conditions read them.
const ROUTE_REQUEST_HEADERS = { accept: 'text/html' }
// A dev server that has stopped answering must not hold the check, or the
// server and browser it started, open.
const TOOL_TIMEOUT_MS = 30_000
// Nine seconds at most, read often: the wait ends on a signal, not on a fixed time.
const SETTLE_INTERVAL_MS = 250
const SETTLE_READS = 36
const BROWSER_TIMEOUT_MS = 20_000
// Routes checked at the same time: a route that waits on data
// then costs the wait once per group, not once per route.
const MAX_CONCURRENCY = 4
/** How many pages `instant` looks at for a link, before it does without. */
const MAX_SOURCES = 4

/**
 * `next experimental-check [check] <paths...>`: requests the given paths from the dev server
 * and reports what Next.js knows about each. Without a name, every check runs
 * except `instant`, which describes a page more than it judges it: the result
 * says when to run it. A name is for iterating on a finding.
 * Uses the running dev server of the project, or starts one for the duration
 * of the check. Requesting every route from a dev server compiles them one by
 * one, so a path is always given.
 */
export async function nextCheck(
  options: NextCheckOptions,
  /** The one check to run. Without it, all of them except `instant`. */
  only: CheckName | undefined,
  routes: string[],
  directory: string | undefined
): Promise<void> {
  if (routes.length === 0 && only !== 'lint') {
    return printAndExit(
      `Pass the paths your change affects: next experimental-check ${only ? only + ' ' : ''}/dashboard\nWhat is checked: next experimental-check --help`,
      // 2 is a mistake in the command, 1 is errors found in the application.
      2
    )
  }
  if (options.from !== undefined && only !== 'instant') {
    return printAndExit(
      `--from is the page the instant check follows a link from: next experimental-check instant ${routes.map(shellArg).join(' ')} --from ${shellArg(options.from)}`,
      2
    )
  }
  // The process exits as soon as the result is printed: a long one written to
  // a pipe would be cut off.
  blockOnOutputWrites()
  const projectDir = getProjectDir(directory)
  // A signal, such as the one a timeout sends, ends the process without its
  // `exit` listeners, which stop the dev server and the browsers started here.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => process.exit(signal === 'SIGINT' ? 130 : 143))
  }
  const config = await projectConfig(projectDir)
  const distDir = path.dirname(config.lockfile)
  const [pages, lint] = await Promise.all([
    only === 'lint'
      ? undefined
      : checkPages(options, only, routes, projectDir, config),
    runs(only, 'lint') ? checkLint(projectDir, distDir) : undefined,
  ])
  const result: CheckResult = {
    ...(pages?.result ?? NO_PAGES),
    ...(lint && { lint }),
    ok:
      (pages?.result.ok ?? true) &&
      !(lint?.status === 'checked' && lint.errors.length > 0),
  }

  if (options.json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    if (result.browserSandbox === false) {
      console.warn(
        'Chromium could not start its sandbox here, so pages were opened without it.'
      )
    }
    const command = (check: CheckName | undefined, paths: string[]) =>
      [
        'next experimental-check',
        check,
        ...paths.map(shellArg),
        directory &&
          (process.platform === 'win32'
            ? `"${directory}"`
            : shellArg(directory)),
        // The rest is about pages, which lint does not open.
        ...(check === 'lint'
          ? []
          : [
              ...(options.width ?? []).map((width) => `--width ${width}`),
              options.from && `--from ${shellArg(options.from)}`,
              // Named without their values: the output of a check is kept in logs.
              ...(options.cookie ?? []).map(
                (cookie) =>
                  `--cookie "${cookie.slice(0, cookie.indexOf('='))}=<value>"`
              ),
              options.url && `--url ${shellArg(options.url)}`,
            ]),
      ]
        .filter(Boolean)
        .join(' ')
    printResult(
      result,
      pages?.devServerUrl,
      only,
      options.width ?? LAYOUT_WIDTHS,
      command,
      options.cookie !== undefined,
      config.app.cacheComponents
    )
  }
  process.exit(result.ok ? 0 : 1)
}

// The result when only the linter ran.
const NO_PAGES: CheckResult = {
  ok: true,
  devServer: 'not used',
  routes: [],
  buildErrors: [],
  configErrors: [],
  otherErrors: [],
  otherRequests: [],
  browser: 'skipped',
  notChecked: [],
}

/** Checks the pages on the project's dev server, or on one started for it. */
async function checkPages(
  options: NextCheckOptions,
  only: CheckName | undefined,
  routes: string[],
  projectDir: string,
  config: Awaited<ReturnType<typeof projectConfig>>
): Promise<{ result: CheckResult; devServerUrl: URL }> {
  const existing = options.url
    ? parseUrl(options.url)
    : findDevServer(config.lockfile)
  // Starting next dev already arbitrates ownership with the project lock.
  // If another dev server wins the race, use it and never stop it.
  const child = existing
    ? undefined
    : startDevServer(projectDir, config.webpack)
  const stop = () => {
    if (child && child.exitCode === null && child.signalCode === null)
      stopDevServer(child)
  }
  if (child) process.once('exit', stop)
  let chromium: ReturnType<typeof launchBrowser> | undefined
  try {
    const ready = existing
      ? { url: existing, state: 'running' as const }
      : waitForDevServer(child!, config.lockfile)
    const executable =
      runs(only, 'browser') || runs(only, 'layout') || runs(only, 'instant')
        ? findBrowser(projectDir)
        : null
    // Warm Chromium in parallel with startup and compilation. Navigation
    // still waits for the server's own findings.
    if (executable) chromium = launchBrowser(executable)
    const server = await ready
    const cookies = cookieHeader(options.cookie)
    if (cookies.cookie) chromium?.useCookies(server.url.origin, cookies.cookie)
    const result = await checkRoutes(
      server.url,
      routes,
      only,
      server.state,
      path.dirname(config.lockfile),
      executable === null ? null : chromium,
      options.width ?? LAYOUT_WIDTHS,
      options.from,
      cookies,
      config.basePath,
      config.app
    )
    return { result, devServerUrl: server.url }
  } finally {
    stop()
    await Promise.all([chromium?.close(), child && waitForExit(child)])
    process.off('exit', stop)
  }
}

const runs = (only: CheckName | undefined, check: CheckName) =>
  only === undefined ? check !== 'instant' : only === check

const cookieHeader = (cookies: string[] = []): { cookie?: string } =>
  cookies.length > 0 ? { cookie: cookies.join('; ') } : {}

// A path as it can be pasted into a shell: `?`, `[` and `&` are quoted.
function shellArg(value: string): string {
  if (/^[\w/.:=@%+,-]+$/.test(value)) return value
  // Single quotes do not quote in cmd.exe. What double quotes leave active in
  // cmd.exe or PowerShell is percent-encoded, which a path can be.
  return process.platform === 'win32'
    ? `"${value.replace(/[^ -~]|["$`\\]/gu, encodeURIComponent)}"`
    : `'${value.replace(/'/g, "'\\''")}'`
}

// Keep compilation and browser memory bounded however many paths are given.
async function inBatches<T>(
  items: T[],
  visit: (item: T, index: number) => Promise<void>,
  key?: (item: T) => string | undefined,
  /** Runs after each batch, before the next one starts. */
  afterBatch?: () => Promise<void>
) {
  let i = 0
  while (i < items.length) {
    const batch: Promise<void>[] = []
    const keys = new Set<string>()
    while (i < items.length && batch.length < MAX_CONCURRENCY) {
      const id = key?.(items[i])
      if (key && batch.length && (!id || keys.has(id))) break
      if (id) keys.add(id)
      batch.push(visit(items[i], i))
      i++
      if (key && !id) break
    }
    await Promise.all(batch)
    // Not after the last one: what follows the batches reads for itself.
    if (i < items.length) await afterBatch?.()
  }
}

async function checkRoutes(
  devServerUrl: URL,
  routes: string[],
  only: CheckName | undefined,
  devServer: CheckResult['devServer'],
  distDir: string,
  /** `null`: not asked for. `undefined`: none found. */
  browser: ReturnType<typeof launchBrowser> | null | undefined,
  widths: number[],
  /** The page `instant` follows a link from. Otherwise it looks for one. */
  from: string | undefined,
  /** The `cookie` header of every request for a page. */
  cookies: { cookie?: string },
  /** The app's `basePath`: routes are named without it. */
  basePath = '',
  app: AppConfig = { rewrites: [], cacheComponents: false }
): Promise<CheckResult> {
  // A single path can start compiling before get_routes finishes scanning
  // the project. Multiple paths need that list up front for safe batching.
  const routeList = listRoutes(devServerUrl)
  // A Pages Router path can start with a locale, and a route's name has none.
  const unlocalized = (pathname: string) => withoutLocale(pathname, app.i18n)
  // The root of an app with a `basePath` is the base path itself: with a
  // final slash it redirects there, and would never be the page.
  const withBasePath = (pathname: string) =>
    basePath && /^\/($|[?#])/.test(pathname)
      ? basePath + pathname.slice(1)
      : basePath + pathname
  // The 404s for a path that is no route of the app. One that a rewrite sent
  // to a route is that route's own answer, which is only known afterwards.
  const noPage = new Map<RouteResult, CheckError>()
  // The results that answered with a page, which a browser can load.
  const documents = new Set<RouteResult>()
  const request = async (
    pathname: string,
    requestId?: string,
    /** The path is a redirect's own destination: it has the base path. */
    asGiven = false
  ) => {
    const url = new URL(
      asGiven ? pathname : withBasePath(pathname),
      devServerUrl
    )
    // A path such as `//example.com` resolves to another host: only the dev
    // server is ever requested.
    if (url.origin !== devServerUrl.origin) return null
    return fetch(url, {
      headers: {
        ...ROUTE_REQUEST_HEADERS,
        ...cookies,
        ...(requestId && requestIdHeaders(requestId)),
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(ROUTE_TIMEOUT_MS),
    }).then(
      async (response) => {
        // Read the whole stream: errors after the shell are part of the route.
        // Its bytes are not kept: a download or a long stream is not held in
        // memory.
        let notFound = false
        const complete = await (async () => {
          const reader = response.body?.getReader()
          if (!reader) return true
          const decoder = new TextDecoder('latin1')
          let tail = ''
          while (true) {
            const { done, value } = await reader.read()
            if (done) return true
            if (notFound) continue
            const text = tail + decoder.decode(value, { stream: true })
            notFound = NOT_FOUND_IN_HTML.test(text)
            tail = text.slice(-100)
          }
        })().catch(() => false)
        const location =
          response.status >= 300 && response.status < 400
            ? response.headers.get('location')
            : null
        // A route handler or a metadata file such as /favicon.ico answers
        // with something else: there is no page to load in a browser.
        const document = (response.headers.get('content-type') ?? '').includes(
          'text/html'
        )
        const to = response.headers.get('x-middleware-rewrite')
        const sentTo = to === null ? undefined : new URL(to, url)
        return {
          status: response.status,
          location,
          complete,
          document,
          notFound: notFound && document && response.ok,
          /** The path the proxy answered this one with. */
          rewritten:
            sentTo?.origin === url.origin
              ? (sentTo.pathname + '/').startsWith(basePath + '/')
                ? sentTo.pathname.slice(basePath.length) || '/'
                : sentTo.pathname
              : undefined,
        }
      },
      () => null
    )
  }

  // `trailingSlash` redirects a path to the same page with or without its
  // final slash: that is still this route, so it is followed.
  const samePage = (location: string | null | undefined, pathname: string) => {
    if (!location) return undefined
    const to = new URL(location, devServerUrl)
    // With another query it is another page: a search for something else.
    const asked = new URL(withBasePath(pathname), devServerUrl)
    return to.origin === devServerUrl.origin &&
      pathnameOf(to.pathname) === pathnameOf(asked.pathname) &&
      to.search === asked.search
      ? to
      : undefined
  }

  // The dev server works out a dynamic route's `generateStaticParams` paths
  // when the route is first requested, so ask for each one once.
  // A pattern is in the pathname: a query such as `?filter[tag]=a` is not one.
  const isPattern = (route: string) => pathnameOf(route).includes('[')
  // A pattern is looked up as the route's own name, whatever final slash or
  // query it was given with.
  const dynamicRoutes = [...new Set(routes.filter(isPattern).map(pathnameOf))]
  // How each of those requests answered: a failure there is why a route has
  // no path to check, which is not the same as a route without static params.
  const discovery = new Map<string, number | undefined>()
  // What a made-up param fails on is not a finding, however late it arrives.
  const discoveryIds = new Set<string>()
  await inBatches(dynamicRoutes, async (route) => {
    const id = randomBytes(4).toString('hex')
    discoveryIds.add(id)
    let response = await request(route, id)
    // `trailingSlash` redirects the pattern to itself with a final slash: the
    // route only works out its paths once that is requested.
    const to = samePage(response?.location, route)
    if (to) response = await request(to.pathname + to.search, id, true)
    discovery.set(route, response?.status)
  })
  const staticPaths = readStaticPaths(
    path.join(distDir, PRERENDER_MANIFEST),
    dynamicRoutes,
    app.i18n
  )

  // Errors recorded before the check, or by the requests above, are not this
  // check's findings.
  const before = new Set(
    (
      (dynamicRoutes.length > 0
        ? await settledErrors(devServerUrl, [...discoveryIds])
        : await callTool<ErrorsOutput>(devServerUrl, 'get_errors', {
            scope: 'server',
          })
      ).serverErrors ?? []
    ).map(errorKey)
  )

  const serverLog = path.join(distDir, 'logs', 'next-development.log')
  const logged = existsSync(serverLog) ? statSync(serverLog).size : 0
  const results: RouteResult[] = []
  let requestsRecorded = false
  // Pages that called `notFound()` after their shell had been sent.
  const notFoundPages = new Set<RouteResult>()
  const requests: {
    result: RouteResult
    started: number
    requestId: string
    rewritten: string | undefined
  }[] = []
  // Errors read between batches, by key.
  const collected = new Map<string, ServerError>()
  // A rewritten path may not name the route that logs its error. Run
  // unknown paths and repeated patterns alone for the timestamp fallback.
  const batchRoutes = routes.length > 1 ? await routeList : []
  const batchNames = new Set(batchRoutes)
  const patterns = batchRoutes.filter((route) => route.includes('['))
  await inBatches(
    routes,
    async (route, index) => {
      const pattern = pathnameOf(route)
      const staticPath = staticPaths.get(pattern)
      const pathname = !isPattern(route)
        ? route
        : staticPath === undefined
          ? undefined
          : // The path stands in for the pattern: a query given with it stays.
            staticPath +
            (route.includes('?') ? route.slice(route.indexOf('?')) : '')
      if (pathname === undefined) {
        // The Pages Router names its generated paths in another function.
        const generates = pagesRoutes.has(pattern)
          ? 'getStaticPaths'
          : 'generateStaticParams'
        results[index] = {
          route,
          status: null,
          // Requested as its pattern, a healthy page can fail on a made-up
          // param, so this is said and not counted as the route's error.
          skipped:
            (discovery.get(pattern) ?? 0) >= 500
              ? `requesting it to find its ${generates} paths answered ${discovery.get(pattern)}, so there is no path to check. Pass the URL of a page that exists.`
              : `no ${generates} paths to check it with. Pass the URL of a page that exists.`,
          errors: [],
        }
        return
      }
      const started = Date.now()
      const requestId = randomBytes(4).toString('hex')
      let requested = pathname
      let response = await request(requested, requestId)
      const to = samePage(response?.location, pathname)
      if (to) {
        // The fragment that was asked for is not part of a redirect: it is
        // kept for the browser pass.
        const fragment = pathname.includes('#')
          ? pathname.slice(pathname.indexOf('#'))
          : ''
        requested =
          (to.pathname.slice(basePath.length) || '/') + to.search + fragment
        // Requested as the server gave it: mapping it back through the
        // base path would ask for the redirecting URL again.
        response = await request(to.pathname + to.search, requestId, true)
      }
      const result: RouteResult = {
        route,
        status: response?.status ?? null,
        errors: [],
      }
      if (requested !== route) result.path = requested
      if (response?.notFound) notFoundPages.add(result)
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
      else if (response?.status === 405)
        result.skipped =
          'it answers 405 to a GET request, so there is no page to open.'
      else if (response?.document) {
        documents.add(result)
      }
      // A 404 for a path no route of the app serves is a mistyped path, not a
      // page that rendered. A route that answers 404 itself is its own result.
      // Only a 404 needs the list: a single path does not wait for it.
      const allRoutes = response?.status === 404 ? await routeList : []
      if (
        response?.status === 404 &&
        // A route handler's own 404 is its answer, not the not-found page.
        response.document &&
        !allRoutes.some(
          (appRoute) =>
            appRoute === pathnameOf(unlocalized(pathname)) ||
            matchesPattern(appRoute, unlocalized(pathname))
        ) &&
        // A rewrite sent this path to a route: the 404 is that route's own
        // answer.
        (response.rewritten === undefined ||
          routeServing(unlocalized(response.rewritten), allRoutes) ===
            undefined) &&
        !app.rewrites.some((rewrite) => {
          const sentTo = rewrittenTo(
            rewrite,
            unlocalized(pathname),
            devServerUrl.host,
            cookies
          )
          return (
            sentTo !== undefined &&
            routeServing(sentTo, allRoutes) !== undefined
          )
        })
      ) {
        const absent: CheckError = {
          name: 'Error',
          message: 'The app has no page at this path.',
        }
        result.errors.push(absent)
        noPage.set(result, absent)
      }
      results[index] = result
      requests.push({
        result,
        started,
        requestId,
        rewritten: response?.rewritten,
      })
    },
    (route) => {
      const pathname = pathnameOf(route)
      return batchNames.has(pathname)
        ? pathname
        : patterns.find((pattern) => matchesPattern(pattern, pathname))
    },
    // The dev server keeps its latest errors only: with many failing paths
    // the first ones would be gone by the time the last batch has answered.
    async () => {
      const { serverErrors = [] } = await callTool<ErrorsOutput>(
        devServerUrl,
        'get_errors',
        { scope: 'server' }
      )
      for (const error of serverErrors) collected.set(errorKey(error), error)
    }
  )

  const appRoutes = await routeList
  const known = routes.length > 1 ? batchNames : new Set(appRoutes)
  requests.sort((a, b) => a.started - b.started)
  const validationRequestIds = requests.map(({ requestId }) => requestId)
  let browserFindings = 0
  let browserMs = 0
  const pages = results.filter((result) => documents.has(result))
  const browserStarted = Date.now()
  let errors = await settledErrors(devServerUrl, validationRequestIds)
  // A browser that was found but does not start (not a browser, missing
  // libraries) says nothing about the app: its pass is not run, like having
  // no browser at all.
  const browserState: { error?: string } = {}
  // The server already says why these fail. A browser would only repeat it,
  // and the answer would come later.
  const failing = new Set(
    errors.serverErrors?.map(({ requestId }) => requestId)
  )
  const explained = new Set(
    requests
      .filter(
        ({ result, requestId }) =>
          (result.status ?? 0) >= 500 &&
          (failing.has(requestId) || (errors.buildErrors ?? []).length > 0)
      )
      .map(({ result }) => result)
  )
  const toOpen = pages.filter((result) => !explained.has(result))
  const openInBrowser = async () => {
    if (!browser || !toOpen.length || !runs(only, 'browser')) return
    for (let i = 0; i < toOpen.length; i += MAX_CONCURRENCY) {
      const group = toOpen.slice(i, i + MAX_CONCURRENCY)
      const findings = await checkInBrowser(
        browser,
        devServerUrl,
        group.map((result) => withBasePath(result.path ?? result.route)),
        serverLog
      ).catch((error: Error) => {
        if (browser.failure) {
          browserState.error = browser.failure.message
          return undefined
        }
        return group.map(() => ({
          errors: [
            {
              name: 'Error',
              message: 'The page did not load in the browser. ' + error.message,
            },
          ],
          warnings: [],
        }))
      })
      if (!findings) break
      for (const [index, result] of group.entries()) {
        const found = findings[index]
        browserFindings += found.errors.length + found.warnings.length
        result.errors.push(
          ...found.errors.map((error) => ({
            ...error,
            source: 'browser' as const,
          }))
        )
        result.warnings = found.warnings
        result.browser = true
      }
    }
    browserMs = Date.now() - browserStarted
    // The browser's quiet window already allowed late server errors to
    // arrive. Take one last snapshot, keeping errors evicted by page loads.
    const after = await callTool<ErrorsOutput>(devServerUrl, 'get_errors', {
      scope: 'server',
      validationRequestIds,
    })
    const seen = new Set(errors.serverErrors?.map(errorKey))
    errors = {
      ...after,
      validation: { ...errors.validation, ...after.validation },
      serverErrors: [
        ...(errors.serverErrors ?? []),
        ...(after.serverErrors ?? []).filter(
          (error) => !seen.has(errorKey(error))
        ),
      ],
    }
  }
  const watchLayout = async () => {
    if (!browser || !runs(only, 'layout')) return
    const visits = toOpen
      // The not-found page takes the place of the whole page.
      .filter((result) => !notFoundPages.has(result))
      .flatMap((result) => {
        result.layout = []
        return widths.map((width) => ({ result, width }))
      })
    const seen = new Map<(typeof visits)[0], Moved[]>()
    await inBatches(visits, async (visit) => {
      const { result, width } = visit
      if (browserState.error !== undefined) return
      const url = new URL(
        withBasePath(result.path ?? result.route),
        devServerUrl
      )
      try {
        const { moved, settled, failed } = await checkLayout(
          browser,
          url,
          width,
          app.cacheComponents,
          distDir
        )
        seen.set(visit, moved)
        if (failed) result.layoutFailed = true
        else if (!settled) (result.layoutUnsettled ??= []).push(width)
      } catch (error) {
        if (!browser.failure) throw error
        browserState.error = browser.failure.message
      }
    })
    for (const visit of visits) {
      if (seen.has(visit) && !visit.result.layoutFailed)
        visit.result.layout?.push(...seen.get(visit)!)
      else delete visit.result.layout
    }
    for (const result of toOpen) {
      if (!result.layout?.length) continue
      const route =
        result.servedBy ??
        routeServing(
          pathnameOf(unlocalized(result.path ?? result.route)),
          appRoutes
        )
      if (route?.includes('[')) result.layoutHasParams = true
    }
    for (const { layoutUnsettled } of toOpen)
      layoutUnsettled?.sort((a, b) => widths.indexOf(a) - widths.indexOf(b))
  }
  // Both open the pages, and neither changes what the other sees.
  await Promise.all([openInBrowser(), watchLayout()])
  {
    const seen = new Set(errors.serverErrors?.map(errorKey))
    errors = {
      ...errors,
      serverErrors: [
        ...[...collected.values()].filter(
          (error) => !seen.has(errorKey(error))
        ),
        ...(errors.serverErrors ?? []),
      ],
    }
  }
  // The pages to look for a link on: the one that was named, or the home page
  // and the others that are checked.
  const sources =
    from !== undefined
      ? [from]
      : ['/', ...pages.map(({ path: at, route }) => at ?? route)].slice(
          0,
          MAX_SOURCES
        )
  // The shell is what Cache Components prerenders: without it there is none.
  if (browser && runs(only, 'instant') && app.cacheComponents) {
    await inBatches(
      toOpen,
      async (result) => {
        if (browserState.error !== undefined) return
        try {
          result.instant = await checkInstant(
            browser,
            new URL(withBasePath(result.path ?? result.route), devServerUrl),
            sources.map(
              (source) => new URL(withBasePath(source), devServerUrl)
            ),
            from !== undefined,
            app.partialPrefetching === true,
            path.join(distDir, 'next-check')
          )
        } catch (error) {
          if (!browser.failure) throw error
          browserState.error = browser.failure.message
        }
      },
      // Not two of one path at once, for the same reason.
      (result) => new URL(result.path ?? result.route, devServerUrl).pathname
    )
  }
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
  const otherRequests: CheckResult['otherRequests'] = []
  // The browser's request renders the route a second time, and the overlay
  // shows server errors too: one finding is reported once.
  const add = (list: CheckResult['otherErrors'], entry: (typeof list)[0]) => {
    const existing = list.find((e) => e.message === entry.message)
    if (!existing) return void list.push(entry)
    if (entry.stack) existing.stack = entry.stack
    // The browser shows the server's errors too.
    if (!entry.source) delete existing.source
  }
  const addOther = (entry: CheckError, route: string | null) => {
    if (!otherRequests.some((e) => e.message === entry.message))
      otherRequests.push({ ...entry, route })
  }
  for (const result of results) {
    for (const entry of result.errors.splice(0)) add(result.errors, entry)
  }
  // The errors that name their request first: an error that does not is then
  // matched against what its route's requests already hold.
  const byId = new Map(requests.map((r) => [r.requestId, r.result]))
  const ofRequest = (error: ServerError) => byId.has(error.requestId ?? '')
  const serverErrors = [...(errors.serverErrors ?? [])].sort(
    (a, b) => Number(ofRequest(b)) - Number(ofRequest(a))
  )
  for (const error of serverErrors) {
    if (before.has(errorKey(error))) continue
    if (discoveryIds.has(error.requestId ?? '')) continue
    // The answer to a load that this check held, not an error of the page.
    if (error.message.startsWith('This route has no static shell to display'))
      continue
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
    const direct = byId.get(error.requestId ?? '')
    if (direct) {
      // A page that only redirects renders nothing to validate, and the
      // validation reports its redirect as the error that prevented it.
      if (
        direct.redirect !== undefined &&
        error.stack?.includes('NEXT_REDIRECT')
      ) {
        delete direct.validation
        continue
      }
      add(direct.errors, entry)
      continue
    }
    const recorded = Date.parse(error.timestamp)
    const ofRoute = requests.filter((r) => {
      // A path given with a query or a final slash: the error carries the
      // route alone.
      const asked = pathnameOf(r.rewritten ?? r.result.path ?? r.result.route)
      // A path that is a route of its own is not a path of the dynamic route
      // beside it: `/blog/new` does not take an error of `/blog/[slug]`.
      if (known.has(asked)) return error.route === asked
      return (
        r.result.route === error.route ||
        asked === error.route ||
        (error.route !== null &&
          (matchesPattern(error.route, r.result.route) ||
            matchesPattern(error.route, asked)))
      )
    })
    // It names a request that is not one of this check's. Neither its route
    // nor its time makes it an error of a page that was checked, except for
    // the pages this check opened in the browser: those requests have ids it
    // does not know.
    if (
      error.requestId !== undefined &&
      !(
        browserMs > 0 &&
        recorded >= browserStarted &&
        ofRoute.some((r) => pages.includes(r.result))
      )
    ) {
      addOther(entry, error.route)
      continue
    }
    const owner =
      (
        ofRoute.find((r) =>
          r.result.errors.some((e) => e.message === error.message)
        ) ??
        ofRoute.findLast((r) => r.started <= recorded) ??
        ofRoute[0]
      )?.result ??
      // An error of an API route, which the page may have fetched: with one
      // request it is that request's, with several it is nobody's in particular.
      (error.route !== null &&
      requests.length === 1 &&
      !appRoutes.includes(error.route)
        ? requests[0].result
        : undefined)
    // A page that was not asked for: another browser or check opened it.
    if (!owner && error.route !== null && appRoutes.includes(error.route)) {
      addOther(entry, error.route)
      continue
    }
    add(owner ? owner.errors : otherErrors, entry)
  }

  // How each page rendered. It is recorded when validation starts, before the
  // errors above settle, and only a render of this check counts: an entry from
  // before the request says nothing about the code as it is now.
  const { routes: renderings = [] } = await callTool<RouteInfoOutput>(
    devServerUrl,
    'get_route_info'
  )
  if (runs(only, 'requests')) {
    const recorded = await readRequests(devServerUrl)
    requestsRecorded = recorded !== undefined
    // A second request for the pages that fetched something says what of it is
    // made again. It renders the page once more, so only when that was asked
    // for. Not for one that failed: it would report its errors twice.
    const second = new Map<RouteResult, string>()
    await Promise.all(
      requests.map(async ({ result, requestId }) => {
        if (
          only !== 'requests' ||
          !documents.has(result) ||
          result.errors.length > 0 ||
          !recorded?.get(requestId)?.fetches.length
        )
          return
        const id = randomBytes(4).toString('hex')
        const response = await request(result.path ?? result.route, id)
        if (response?.status === result.status) second.set(result, id)
      })
    )
    const again = second.size > 0 ? await readRequests(devServerUrl) : undefined
    for (const { result, requestId } of requests) {
      const first = recorded?.get(requestId)
      if (!first || !documents.has(result)) continue
      result.requests = describePageRequests(
        first,
        again?.get(second.get(result) ?? '')
      )
    }
  }
  for (const { result, started } of requests) {
    // A response that failed is not a rendering of the page, and a route that
    // failed validation does not build, so it has none to name.
    if (
      result.redirect !== undefined ||
      result.status === null ||
      result.status >= 500 ||
      result.validation === 'failed'
    )
      continue
    // Without the final slash a `trailingSlash` redirect adds: the dev server
    // records the pathname without it.
    const pathname = pathnameOf(result.path ?? result.route)
    const entry = renderings.find(
      (r) =>
        (r.pathname === pathname || r.pathname === basePath + pathname) &&
        Date.parse(r.timestamp) >= started
    )
    if (entry) {
      if (runs(only, 'rendering')) result.rendering = entry.rendering
      if (entry.cookiesReadAt && Date.parse(entry.cookiesReadAt) >= started) {
        result.readsCookies = true
      }
      if (
        entry.route &&
        // The not-found page is no route of the app.
        known.has(entry.route) &&
        entry.route !== pathname &&
        !matchesPattern(entry.route, pathname)
      ) {
        result.servedBy = entry.route
        const absent = noPage.get(result)
        if (absent) {
          result.errors = result.errors.filter((error) => error !== absent)
        }
      }
    }
  }

  // The proxy can answer a path with any route, also one with its own.
  for (const { result, rewritten } of requests) {
    if (rewritten === undefined || result.redirect !== undefined) continue
    const route = routeServing(unlocalized(rewritten), appRoutes)
    if (
      route !== undefined &&
      route !== routeServing(pathnameOf(unlocalized(result.route)), appRoutes)
    )
      result.servedBy = route
  }

  // A path that is no route of its own and that a rewrite sends to a route was
  // served by that route.
  for (const result of results) {
    if (
      !result ||
      result.servedBy !== undefined ||
      result.skipped !== undefined ||
      result.redirect !== undefined ||
      result.status === null
    )
      continue
    const asked = unlocalized(result.path ?? result.route)
    if (routeServing(pathnameOf(asked), appRoutes) !== undefined) continue
    for (const rewrite of app.rewrites) {
      const sentTo = rewrittenTo(rewrite, asked, devServerUrl.host, cookies)
      const route =
        sentTo === undefined ? undefined : routeServing(sentTo, appRoutes)
      if (route !== undefined) {
        result.servedBy = route
        break
      }
    }
  }

  const buildErrors = (errors.buildErrors ?? []).map((e) =>
    // The compiler colors its code frame, whoever reads it.
    stripVTControlCharacters(e.message)
      .replace(/\n\s*\n(\s*\n)+/g, '\n\n')
      .trim()
  )
  const configErrors = errors.configErrors ?? []
  const logPath = path.relative(process.cwd(), serverLog)
  const loggedError = firstErrorIn(serverLog, logged)
  for (const result of results) {
    // What failed before the page could run, such as a module that is not
    // found, is only in the log. It does not say which page that was.
    if (
      !result.errors.some((e) => e.source !== 'browser') &&
      result.status !== null &&
      result.status >= 500
    ) {
      result.errors.push({
        name: 'Error',
        message:
          buildErrors.length > 0
            ? 'The page failed: the code does not compile.'
            : loggedError === undefined
              ? `The page failed, and the server recorded no error for it. Its log may say why: ${logPath}`
              : `The page failed before it ran. The server's log has this from the same time: ${loggedError} (${logPath})`,
      })
    }
    result.outcome = outcomeOf(result)
  }
  // A path given for a dynamic route covers the route's pattern.
  // A route whose page was not seen was not checked.
  const covered = new Set(
    routes
      .filter((_, index) => results[index]?.outcome !== 'not checked')
      .map((asked) => routeServing(pathnameOf(unlocalized(asked)), appRoutes))
  )
  const notChecked = appRoutes.filter(
    (route) =>
      !covered.has(route) &&
      // A path that a rewrite or the proxy sent to this route checked it.
      !results.some((r) => r.servedBy === route)
  )
  return {
    ok:
      buildErrors.length === 0 &&
      otherErrors.length === 0 &&
      results.every(
        ({ outcome }) => outcome === 'passed' || outcome === 'not checked'
      ) &&
      // A check that saw no page has nothing to pass.
      results.some(({ outcome }) => outcome === 'passed'),
    devServer,
    routes: results,
    buildErrors,
    configErrors,
    notChecked,
    otherErrors,
    ...(runs(only, 'requests') && { requestsRecorded }),
    browser:
      browser === null
        ? 'skipped'
        : browserState.error !== undefined
          ? 'failed'
          : !browser
            ? 'not found'
            : // Every path redirected or answered with something that is
              // not a page: the browser had nothing to load.
              pages.length === 0
              ? 'no page'
              : 'checked',
    ...(browserState.error !== undefined && {
      browserError: browserState.error,
    }),
    ...(browser?.sandboxed === false && { browserSandbox: false as const }),
    ...(browser &&
      pages.length > 0 &&
      runs(only, 'browser') &&
      browserState.error === undefined && { browserFindings, browserMs }),
    otherRequests,
  }
}

/** The one place that says what a path's result amounts to. */
function outcomeOf(result: RouteResult): Outcome {
  if (result.errors.length > 0 || result.validation === 'failed')
    return 'failed'
  if (result.skipped !== undefined || result.redirect !== undefined)
    return 'not checked'
  if (result.status === null || result.status >= 500) return 'failed'
  return result.validation === 'pending' ? 'not finished' : 'passed'
}

/** `/dashboard/?tab=1` and `/dashboard` are the same page. */
const pathnameOf = (asked: string) =>
  asked.split(/[?#]/)[0].replace(/(?<=.)\/$/, '')

/**
 * The path a rewrite sends a path to, when its `source` matches, its `has`
 * and `missing` hold for the request a check makes, and it stays in the app.
 */
function rewrittenTo(
  rewrite: AppConfig['rewrites'][number],
  /** The path as it was asked for, with its query. */
  asked: string,
  host: string,
  cookies: { cookie?: string }
): string | undefined {
  try {
    const params = getPathMatch(rewrite.source)(pathnameOf(asked))
    if (params === false || !rewrite.destination.startsWith('/')) {
      return undefined
    }
    if (rewrite.has || rewrite.missing) {
      // A check sends no headers of the app's own, only the cookies it is given.
      const headers = { ...ROUTE_REQUEST_HEADERS, ...cookies, host }
      const query = Object.fromEntries(
        new URL(asked, 'http://n').searchParams.entries()
      )
      const captured = matchHas(
        { headers },
        query,
        rewrite.has,
        rewrite.missing
      )
      if (captured === false) return undefined
      // The destination can use what a condition captured.
      Object.assign(params, captured)
    }
    return compile(pathnameOf(rewrite.destination), { validate: false })(params)
  } catch {
    return undefined
  }
}

/** The locale a Pages Router path starts with, when it starts with one. */
function localeOf(pathname: string, i18n: AppConfig['i18n']) {
  return i18n?.locales.find(
    (l) =>
      pathname === `/${l}` ||
      pathname.startsWith(`/${l}/`) ||
      pathname.startsWith(`/${l}?`)
  )
}

/** A path as its route knows it: a route's pattern has no locale. */
function withoutLocale(pathname: string, i18n: AppConfig['i18n']): string {
  const locale = localeOf(pathname, i18n)
  if (locale === undefined) return pathname
  const rest = pathname.slice(locale.length + 1)
  return rest.startsWith('/') ? rest : `/${rest}`
}

/** Dynamic routes in the order the router tries them. */
function byPrecedence(routes: string[]): string[] {
  try {
    return getSortedRoutes(routes)
  } catch {
    // Routes that conflict are an error of the app, reported elsewhere.
    return routes
  }
}

/**
 * The route of the app that serves a path: the route itself, or the first
 * dynamic route that matches it in the order the router tries them.
 */
function routeServing(pathname: string, appRoutes: string[]) {
  if (appRoutes.includes(pathname)) return pathname
  return byPrecedence(appRoutes.filter((route) => route.includes('['))).find(
    (route) => matchesPattern(route, pathname)
  )
}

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
  validationRequestIds: string[] = []
): Promise<ErrorsOutput> {
  const read = (scope: 'server' | 'validation') =>
    callTool<ErrorsOutput>(devServerUrl, 'get_errors', {
      scope,
      validationRequestIds,
    })
  const deadline = Date.now() + SETTLE_READS * SETTLE_INTERVAL_MS
  let errors = await read('server')
  let stable = 0
  while (Date.now() < deadline) {
    const { validation } = errors
    const status = validationRequestIds.map((id) => validation?.[id])
    if (status.includes('pending')) {
      // No browser round trips, source mapping or compilation error
      // collection until the validation worker has finished.
      do {
        await new Promise((resolve) => setTimeout(resolve, 50))
        const progress = await read('validation')
        if (!Object.values(progress.validation ?? {}).includes('pending')) break
      } while (Date.now() < deadline)
      errors = await read('server')
      stable = 0
      continue
    }
    if (status.length && status.every((value) => value !== undefined)) break
    if (stable >= 2) break
    // Some requests (including Pages Router) have no validation signal.
    await new Promise((resolve) => setTimeout(resolve, SETTLE_INTERVAL_MS))
    const next = await read('server')
    const latest = next.serverErrors?.at(-1)
    const previous = errors.serverErrors?.at(-1)
    stable =
      (next.serverErrors ?? []).length === (errors.serverErrors ?? []).length &&
      (!latest || (previous && errorKey(latest) === errorKey(previous)))
        ? stable + 1
        : 0
    errors = next
  }
  return errors
}

// Each context gets a unique fragment shared by its overlay and forwarded
// console messages. Even two queries on the same page can load together.
async function checkInBrowser(
  browser: ReturnType<typeof launchBrowser>,
  devServerUrl: URL,
  pathnames: string[],
  logFile: string
) {
  let offset = existsSync(logFile) ? statSync(logFile).size : 0
  const pages = pathnames.map((pathname) => {
    const id = randomBytes(4).toString('hex')
    const marker = '#next-check-' + id
    const url = new URL(pathname, devServerUrl)
    // A fragment that was asked for follows the marker, and the page restores
    // it as it opens: a page can choose its first state from the fragment.
    url.hash = url.hash.length > 1 ? `${marker}~${url.hash.slice(1)}` : marker
    return {
      id,
      marker,
      url,
      connected: false,
      loaded: false,
      previous: '',
      quietSince: 0,
      errors: [] as CheckError[],
      warnings: new Set<string>(),
    }
  })
  const byId = new Map(pages.map((page) => [page.id, page]))
  function collectWarnings() {
    if (!existsSync(logFile) || statSync(logFile).size === offset) return
    const text = readFrom(logFile, offset)
    const complete = text.slice(0, text.lastIndexOf('\n') + 1)
    offset += Buffer.byteLength(complete)
    for (const line of complete.split('\n')) {
      if (!line) continue
      try {
        const row = JSON.parse(line)
        const page = byId.get(row.checkId)
        // Only this page's own output shows that it connected: the dev
        // server's `browserConnected` is true for any tab, of any page.
        if (page && row.source === 'Browser') page.connected = true
        if (page && row.source === 'Browser' && row.level === 'WARN') {
          page.warnings.add(String(row.message))
          page.quietSince = Date.now()
        }
      } catch {}
    }
  }
  const deadline = Date.now() + BROWSER_TIMEOUT_MS
  // A page that fails to open must not leave the ones that did open running.
  const opened = await Promise.allSettled(
    pages.map((page) => browser.open(page.url.href))
  )
  const closePages = opened.flatMap((page) =>
    page.status === 'fulfilled' ? [page.value] : []
  )
  try {
    const failed = opened.find((page) => page.status === 'rejected')
    if (failed) throw failed.reason
    // The document being ready doesn't mean hydration has finished. Keep
    // observing each page for 600 ms after its last change. Activity in
    // unrelated tabs or in the server log must not restart this window.
    while (Date.now() < deadline) {
      if (browser.failure) throw browser.failure
      await new Promise((resolve) => setTimeout(resolve, 150))
      const state = await callTool<ErrorsOutput>(devServerUrl, 'get_errors')
      collectWarnings()
      for (const page of pages) {
        const loadedBefore = page.loaded
        page.loaded ||=
          state.loadedPages?.some((url) => url.endsWith(page.marker)) ?? false
        const session = (state.sessionErrors ?? []).filter((e) =>
          e.url.endsWith(page.marker)
        )
        page.connected ||= page.loaded || session.length > 0
        const current = JSON.stringify(session)
        if (!loadedBefore || current !== page.previous || !page.quietSince) {
          page.quietSince = Date.now()
        }
        if (current === page.previous) continue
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
      if (
        pages.every(
          (page) => page.loaded && Date.now() - page.quietSince >= 600
        )
      )
        break
    }
  } finally {
    await Promise.all(closePages.map((close) => close()))
  }
  collectWarnings()
  return pages.map(({ loaded, connected, errors, warnings }) => {
    if (!loaded && connected) {
      warnings.add(
        `The page was still loading in the browser after ${BROWSER_TIMEOUT_MS / 1000} s, so its browser errors may be incomplete.`
      )
    } else if (!loaded) {
      errors.push({
        name: 'Error',
        message: `The page did not load in the browser after ${BROWSER_TIMEOUT_MS / 1000} s.`,
      })
    }
    return { errors, warnings: [...warnings] }
  })
}

/**
 * The browser pages are loaded in: `CHROME_PATH`, the Chromium of the
 * project's Playwright, or an installed Chrome.
 */
function findBrowser(projectDir: string): string | undefined {
  const configured = process.env.CHROME_PATH
  if (configured && existsSync(configured)) return configured
  for (const name of ['playwright-core', 'playwright', '@playwright/test']) {
    try {
      const executable = require(
        require.resolve(name, { paths: [projectDir] })
      ).chromium.executablePath()
      if (executable && existsSync(executable))
        return headlessShellOf(executable) ?? executable
    } catch {}
  }
  return (
    playwrightBrowser() ??
    [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    ].find((file) => existsSync(file))
  )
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

function executableIn(dir: string, depth: number): string | undefined {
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

/**
 * The headless shell `playwright install` puts beside a full Chromium. It is
 * what Playwright runs headless tests in: the same engine without the browser
 * around it, which starts several times faster on a machine with few cores.
 */
function headlessShellOf(executable: string): string | undefined {
  const [, folder, revision] =
    /^(.*[\\/])chromium-(\d+)[\\/]/.exec(executable) ?? []
  return revision
    ? executableIn(folder + 'chromium_headless_shell-' + revision, 5)
    : undefined
}

/**
 * The Chromium builds `playwright install` downloaded, newest first, and of
 * the same version the headless shell. Read from Playwright's browser folder, so
 * it does not depend on the version of Playwright the project has.
 */
function playwrightBrowser(): string | undefined {
  const home = os.homedir()
  const folders = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(home, '.cache', 'ms-playwright'),
    path.join(home, 'Library', 'Caches', 'ms-playwright'),
    process.env.LOCALAPPDATA &&
      path.join(process.env.LOCALAPPDATA, 'ms-playwright'),
    '/ms-playwright',
  ]
  const revision = (name: string) => Number(name.split('-').pop()) || 0
  for (const folder of folders) {
    if (!folder) continue
    let names: string[]
    try {
      names = readdirSync(folder)
    } catch {
      continue
    }
    const isShell = (name: string) =>
      name.startsWith('chromium_headless_shell-')
    for (const name of names
      .filter((n) => n.startsWith('chromium-') || isShell(n))
      .sort(
        (x, y) =>
          revision(y) - revision(x) || Number(isShell(y)) - Number(isShell(x))
      )) {
      const executable = executableIn(path.join(folder, name), 5)
      if (executable) return executable
    }
  }
}

/**
 * The first `generateStaticParams` (or `getStaticPaths`) path of each dynamic
 * route. Discovery requests wait for the dev server's manifest update,
 * including when the route generates no paths.
 */
function readStaticPaths(
  file: string,
  routes: string[],
  i18n?: AppConfig['i18n']
): Map<string, string> {
  const found = new Map<string, string>()
  if (!routes.length) return found
  try {
    const manifest: {
      routes: Record<string, unknown>
      dynamicRoutes: Record<string, { routeRegex: string }>
    } = JSON.parse(readFileSync(file, 'utf8'))
    const paths = Object.keys(manifest.routes).filter((p) => !p.includes('['))
    // A path is a sample of the route that serves it: of two routes that
    // match, such as `/[...slug]` and `/docs/[...path]`, the one the router
    // picks.
    const matchers = byPrecedence(Object.keys(manifest.dynamicRoutes)).map(
      (route) =>
        [route, new RegExp(manifest.dynamicRoutes[route].routeRegex)] as const
    )
    // The Pages Router writes a generated path with its locale first, the
    // default locale included, and a route's pattern has none.
    const locale = (p: string) => localeOf(p, i18n)
    const unlocalized = (p: string) => withoutLocale(p, i18n)
    for (const route of routes) {
      if (!manifest.dynamicRoutes[route]) continue
      const pathname = paths.find(
        (p) =>
          matchers.find(([, matcher]) => matcher.test(unlocalized(p)))?.[0] ===
          route
      )
      if (pathname) {
        // The default locale's path is the one without a prefix.
        found.set(
          route,
          locale(pathname) === i18n?.defaultLocale
            ? unlocalized(pathname)
            : pathname
        )
      }
    }
  } catch {}
  return found
}

async function listRoutes(devServerUrl: URL): Promise<string[]> {
  const { appRouter = [], pagesRouter = [] } = await callTool<{
    appRouter?: string[]
    pagesRouter?: string[]
  }>(devServerUrl, 'get_routes', { includeRouteHandlers: false })
  // Route handlers and API routes are requests with their own inputs: a GET
  // without them says little, so only pages are checked.
  for (const route of pagesRouter) {
    if (!appRouter.includes(route)) pagesRoutes.add(route)
  }
  return [...new Set([...appRouter, ...pagesRouter])].sort()
}

/** The routes the Pages Router serves, known once the routes are listed. */
const pagesRoutes = new Set<string>()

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
    signal: AbortSignal.timeout(TOOL_TIMEOUT_MS),
  }).catch((error) =>
    printAndExit(
      error?.name === 'TimeoutError'
        ? `The dev server at ${devServerUrl.origin} did not answer ${name} within ${TOOL_TIMEOUT_MS / 1000} s.`
        : `Could not reach the dev server at ${devServerUrl.origin}: ${error.message}` +
            // Node does not trust the self-signed certificate of
            // `next dev --experimental-https`.
            (devServerUrl.protocol === 'https:'
              ? '\nThe dev server uses HTTPS, and next experimental-check cannot verify a self-signed certificate. Run next dev without --experimental-https for the check.'
              : '')
    )
  )
  // The endpoint answers loopback hosts only.
  if (response.status === 403) {
    return printAndExit(
      `The dev server at ${devServerUrl.origin} answers next experimental-check on localhost only. Run next dev without --hostname for the check.`
    )
  }
  // The deadline covers the body too: a response can start and never end.
  const text = await response
    .text()
    .catch(() =>
      printAndExit(
        `The dev server at ${devServerUrl.origin} did not finish answering ${name} within ${TOOL_TIMEOUT_MS / 1000} s.`
      )
    )
  const data = text.match(/data: ({.*})/s)?.[1] ?? text
  try {
    const result = JSON.parse(JSON.parse(data).result.content[0].text)
    if (typeof result?.error === 'string' && !('serverErrors' in result)) {
      return printAndExit(`The dev server's ${name} failed: ${result.error}`)
    }
    return result
  } catch {
    return printAndExit(
      `The dev server at ${devServerUrl.origin} did not answer ${name}. next experimental-check needs the dev server of the same Next.js version, without \`experimental.mcpServer: false\` in its config.`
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
  app: AppConfig
}

/** What a check needs to know about how the app routes a path. */
type AppConfig = {
  cacheComponents: boolean
  /** Links prefetch what does not depend on their own URL. */
  partialPrefetching?: boolean
  /** Pages Router locales: generated paths carry one as their first segment. */
  i18n?: { locales: readonly string[]; defaultLocale: string }
  /** The app's rewrites: a path one sends to a route is a path of the app. */
  rewrites: {
    source: string
    destination: string
    has?: RouteHas[]
    missing?: RouteHas[]
  }[]
}
async function projectConfig(projectDir: string): Promise<ProjectConfig> {
  const load = () =>
    loadConfig(PHASE_DEVELOPMENT_SERVER, projectDir, { silent: true })
  // Sets the bundler the way `next dev` does, so that options only
  // Turbopack supports are accepted.
  parseBundlerArgs({})
  const chosen = process.env.TURBOPACK !== 'auto'
  let loaded: Awaited<ReturnType<typeof load>>
  let webpack = false
  try {
    loaded = await load()
  } catch (error) {
    // Turbopack was only the default: a config with an option only webpack
    // supports is loaded the way `next dev --webpack` does.
    if (chosen) throw error
    delete process.env.TURBOPACK
    try {
      loaded = await load()
      webpack = true
    } catch {
      throw error
    }
  }
  // A `webpack` hook with no Turbopack config is a project that runs
  // `next dev --webpack`: Turbopack does not start on it.
  webpack ||=
    // Only when the bundler was not chosen: `TURBOPACK=1` with a webpack
    // hook runs Turbopack, as it does for `next dev`.
    !chosen &&
    typeof loaded.webpack === 'function' &&
    // Every loaded config is given `turbopack.root`: that one is not
    // the project's own Turbopack config.
    Object.keys(loaded.turbopack ?? {}).every((key) => key === 'root') &&
    !(await hasOwnTurbopackConfig(projectDir))
  let paths = { distDir: loaded.distDir, basePath: loaded.basePath ?? '' }
  if (webpack && !chosen) {
    // The server runs without TURBOPACK set, and a config can read it. This
    // process has evaluated the config file with it set and would get the
    // same module again, so the paths are read in a process of their own.
    delete process.env.TURBOPACK
    paths = (await pathsInNewProcess(projectDir)) ?? paths
  }
  let rewrites: AppConfig['rewrites'] = []
  try {
    const configured = await loaded.rewrites?.()
    rewrites = (
      Array.isArray(configured)
        ? configured
        : [
            ...(configured?.beforeFiles ?? []),
            ...(configured?.afterFiles ?? []),
            ...(configured?.fallback ?? []),
          ]
    ).map(({ source, destination, has, missing }) => ({
      source,
      destination,
      has,
      missing,
    }))
  } catch {
    // A rewrites function that throws is the dev server's to report.
  }
  return {
    lockfile: path.join(projectDir, paths.distDir, 'lock'),
    basePath: paths.basePath,
    webpack,
    app: {
      cacheComponents: loaded.cacheComponents === true,
      partialPrefetching: loaded.partialPrefetching === true,
      i18n: loaded.i18n
        ? {
            locales: loaded.i18n.locales,
            defaultLocale: loaded.i18n.defaultLocale,
          }
        : undefined,
      rewrites,
    },
  }
}

const PATHS_PREFIX = '__next_check_paths__'
// Loading a config takes well under a second. Past this, the paths of the
// config this process loaded are used.
const PATHS_TIMEOUT_MS = 10_000

/**
 * The `distDir` and `basePath` of the project's config as a new process
 * with this process's environment loads it.
 */
function pathsInNewProcess(
  projectDir: string
): Promise<{ distDir: string; basePath: string } | undefined> {
  // A config can leave a timer or a watcher running: the helper exits once
  // its line is written, and is not waited for longer than the timeout.
  const script =
    `require(${JSON.stringify(require.resolve('../server/config'))}).default(` +
    `${JSON.stringify(PHASE_DEVELOPMENT_SERVER)}, ${JSON.stringify(projectDir)}, { silent: true })` +
    `.then((c) => process.stdout.write(${JSON.stringify(PATHS_PREFIX)} + JSON.stringify({ distDir: c.distDir, basePath: c.basePath || '' }) + '\\n', () => process.exit(0)), () => process.exit(1))`
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', script], {
      cwd: projectDir,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    let out = ''
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      child.kill()
      // The config file can print lines of its own.
      const line = out.split('\n').find((l) => l.startsWith(PATHS_PREFIX))
      try {
        resolve(line ? JSON.parse(line.slice(PATHS_PREFIX.length)) : undefined)
      } catch {
        resolve(undefined)
      }
    }
    const timer = setTimeout(finish, PATHS_TIMEOUT_MS)
    child.stdout.on('data', (chunk) => {
      out += chunk
      // The line is complete: nothing more is needed from the helper.
      if (
        out
          .split('\n')
          .slice(0, -1)
          .some((l) => l.startsWith(PATHS_PREFIX))
      )
        finish()
    })
    child.on('error', finish)
    child.on('close', finish)
  })
}

/**
 * Whether the project's config file sets `turbopack` itself, even to `{}`:
 * that is how a project with a `webpack` hook opts into Turbopack for
 * `next dev`. Only the config as written tells an empty one from none.
 */
async function hasOwnTurbopackConfig(projectDir: string): Promise<boolean> {
  try {
    let raw: unknown = interopDefault(
      await loadConfig(PHASE_DEVELOPMENT_SERVER, projectDir, {
        rawConfig: true,
        silent: true,
      })
    )
    if (typeof raw === 'function') {
      raw = await raw(PHASE_DEVELOPMENT_SERVER, { defaultConfig })
    }
    return Boolean((raw as { turbopack?: unknown } | null)?.turbopack)
  } catch {
    return false
  }
}

function findDevServer(lockfile: string): URL | undefined {
  const content = readLockfileContent(lockfile)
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

/** The first line of the first error that a server log gained after `offset`. */
function firstErrorIn(logFile: string, offset: number): string | undefined {
  if (!existsSync(logFile)) return undefined
  for (const line of readFrom(logFile, offset).split('\n')) {
    try {
      const { source, level, message } = JSON.parse(line)
      if (source !== 'Server' || level !== 'ERROR') continue
      return stripVTControlCharacters(String(message))
        .replace(/^\s*⨯\s*/, '')
        .split('\n')[0]
    } catch {}
  }
  return undefined
}

/**
 * Stops the dev server the check started. `next dev` runs its server in a
 * child of its own: on Windows killing the parent leaves that child running
 * and holding the project's dev lock, so the whole tree is ended there.
 */
function stopDevServer(child: ChildProcess) {
  if (process.platform === 'win32' && child.pid !== undefined) {
    const { status } = spawnSync(
      'taskkill',
      ['/pid', String(child.pid), '/T', '/F'],
      { stdio: 'ignore' }
    )
    if (status === 0) return
  }
  child.kill()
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
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: {
        ...process.env,
        NEXT_PRIVATE_CHECK_SERVER: '1',
        // Avoid passing the implicit Turbopack default alongside --webpack.
        ...(webpack ? { TURBOPACK: undefined } : undefined),
      },
    }
  )
}

function waitForExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null)
    return Promise.resolve()
  return new Promise((resolve) => child.once('exit', () => resolve()))
}

function waitForDevServer(
  child: ChildProcess,
  lockfile: string
): Promise<{ url: URL; state: CheckResult['devServer'] }> {
  // The lockfile is written before the server is ready. The dev CLI
  // forwards its worker's ready message with the port selected by the OS.
  return new Promise((resolve) => {
    let output = ''
    const drain = (chunk: Buffer) => {
      output = (output + chunk).slice(-8192)
    }
    child.stdout?.on('data', drain)
    child.stderr?.on('data', drain)
    const timer = setTimeout(() => {
      printAndExit(
        'next experimental-check timed out starting a dev server.\n\n' +
          output.trim()
      )
    }, DEV_SERVER_START_TIMEOUT_MS)
    child.once('error', (error) => printAndExit(error.message))
    const onExit = () => {
      clearTimeout(timer)
      const url = findDevServer(lockfile)
      if (url) resolve({ url, state: 'running' })
      else
        printAndExit(
          'next experimental-check could not start a dev server.\n\n' +
            output.trim()
        )
    }
    child.once('exit', onExit)
    child.once(
      'message',
      (msg: { nextServerReady?: boolean; port?: number }) => {
        if (msg.nextServerReady && msg.port) {
          clearTimeout(timer)
          child.off('exit', onExit)
          child.stdout?.off('data', drain).resume()
          child.stderr?.off('data', drain).resume()
          resolve({
            url: new URL('http://127.0.0.1:' + msg.port),
            state: 'started',
          })
        }
      }
    )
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
  (r.path === undefined ? r.route : `${r.route} (${r.path})`) +
  (r.servedBy === undefined ? '' : ` (rewritten to ${r.servedBy})`)

// The symbols and names of the `next build` route table.
const RENDERINGS: Record<RouteRendering, string> = {
  static: '○ Static',
  'partial-prerender': '◐ Partial Prerender',
  dynamic: 'ƒ Dynamic',
}

function errorText(error: CheckError): string {
  const message = `${error.name}: ${error.message}`
  if (!error.stack) return message
  if (error.stack.startsWith(message)) return error.stack.trimEnd()
  return `${message}\n${error.stack.trimEnd()}`
}

// How many of the app's other routes are named.
const ROUTES_SHOWN = 5

type Status = 'ERROR' | 'WARNING' | 'PENDING' | 'INFO' | 'OK'

const STATUS_COLOR: Record<Status, (text: string) => string> = {
  ERROR: red,
  WARNING: yellow,
  PENDING: yellow,
  INFO: (text) => text,
  OK: green,
}

const VALIDATIONS: Record<DevValidationStatus, string> = {
  passed: 'Cache Components validation passed.',
  failed: 'Cache Components validation failed.',
  skipped: 'Cache Components validation did not run for this page.',
  pending: 'Cache Components validation is still running.',
}

function printResult(
  result: CheckResult,
  /** Absent when only the linter ran. */
  devServerUrl: URL | undefined,
  only: CheckName | undefined,
  widths: number[],
  /** A command to run next, for one check or for all of them. */
  command: (check: CheckName | undefined, paths: string[]) => string,
  /** Whether the paths were opened with cookies. */
  withCookies: boolean,
  /** Without Cache Components, there is nothing for `instant` to show. */
  cacheComponents: boolean
) {
  const print = (text: string, indent = 0) =>
    console.log(
      withoutTerminalControls(text).replace(/^(?=.)/gm, ' '.repeat(indent))
    )
  const errors: string[] = []
  const warnings: string[] = []
  // Every check has one line of the same form, with its own status: what a
  // line is about never depends on the lines around it.
  const row = (
    status: Status,
    name: string,
    text: string,
    /** The page it is about. Without it, it is about the project. */
    page?: string
  ) => {
    const subject = page === undefined ? name : `${name} on ${page}`
    if (status === 'ERROR') errors.push(subject)
    if (status === 'WARNING') warnings.push(subject)
    print(
      `${STATUS_COLOR[status](status.padEnd(8))} ${name.padEnd(10)} ${text}`,
      2
    )
  }
  const advised = new Set<string>()
  // The finding is printed in full. This is for after it is fixed.
  const again = (check: CheckName | undefined, paths: string[]) =>
    print(`After fixing this, run: ${command(check, paths)}`, 4)

  if (devServerUrl)
    print(
      result.devServer === 'started'
        ? 'Dev server: none was running, so one was started for this check. It is stopped again.'
        : `Dev server: ${devServerUrl.origin}, already running.`
    )

  for (const r of result.routes) {
    if (r.redirect !== undefined && r.errors.length === 0) {
      print(
        `\n${bold(r.route)}  ${r.status}, redirects to ${r.redirect}. Not checked.`
      )
      if (!withCookies) {
        print(
          `If it needs a signed-in user: ${command(only, [r.route])} --cookie "<name>=<value>"`,
          2
        )
      }
      continue
    }
    if (r.outcome === 'not checked') {
      print(
        `\n${bold(r.route)}  ${r.status === null ? '' : `${r.status}. `}Not checked: ${r.skipped}`
      )
      continue
    }
    print(`\n${bold(label(r))}  ${r.status ?? 'request failed'}`)
    const serverErrors = r.errors.filter((e) => e.source !== 'browser')
    const served = outcomeOf({ ...r, errors: serverErrors })
    const opened = r.path ?? r.route

    row(
      served === 'failed'
        ? 'ERROR'
        : served === 'not finished'
          ? 'PENDING'
          : 'OK',
      'errors',
      [
        serverErrors.length > 0
          ? `${count(serverErrors.length, 'error')}.`
          : 'No server errors.',
        r.validation !== undefined && VALIDATIONS[r.validation],
      ]
        .filter(Boolean)
        .join(' '),
      r.route
    )
    for (const e of serverErrors) print(errorText(e), 4)
    if (served === 'failed') again('errors', [opened])
    if (served === 'not finished')
      print(`To see its result, run: ${command('errors', [opened])}`, 4)
    if (r.rendering) row('INFO', 'rendering', RENDERINGS[r.rendering])

    if (result.browser === 'checked' && !r.browser && (r.status ?? 0) >= 500)
      row(
        'INFO',
        'browser',
        'Not opened in the browser: the page fails on the server.',
        r.route
      )
    if (result.browser === 'checked' && r.browser) {
      const browserErrors = r.errors.filter((e) => e.source === 'browser')
      const consoleWarnings = r.warnings ?? []
      const found = [
        browserErrors.length > 0 && count(browserErrors.length, 'error'),
        consoleWarnings.length > 0 &&
          count(consoleWarnings.length, 'console warning'),
      ].filter(Boolean)
      row(
        browserErrors.length > 0
          ? 'ERROR'
          : consoleWarnings.length > 0
            ? 'WARNING'
            : 'OK',
        'browser',
        found.length > 0
          ? `${found.join(', ')}.`
          : 'No hydration errors, client errors or console warnings.',
        r.route
      )
      for (const e of browserErrors) print(errorText(e), 4)
      for (const w of consoleWarnings) print(`Warning: ${w}`, 4)
      if (found.length > 0) again('browser', [opened])
    }

    if (r.layoutFailed) {
      row(
        'INFO',
        'layout',
        'Not checked: the page shows an error instead of its content.',
        r.route
      )
    }
    if (r.layout) {
      const moved = describeMoved(r.layout)
      const unfinished =
        r.layoutUnsettled &&
        `At ${r.layoutUnsettled.join(' and ')} px wide the page had not finished loading when this check stopped, so what moves later is not known.`
      // What a signed-in user gets was not loaded.
      const unseen = r.readsCookies && !withCookies
      row(
        moved.length > 0
          ? 'WARNING'
          : r.layoutUnsettled || unseen
            ? 'INFO'
            : 'OK',
        'layout',
        moved.length > 0
          ? 'Content moves while the page loads.'
          : r.layoutUnsettled
            ? `Nothing moved while this check looked. ${unfinished}`
            : unseen
              ? `Nothing moves while the page loads without cookies, at ${widths.join(' and ')} px wide. The page reads cookies, so what a signed-in user sees was not checked.`
              : `Nothing moves while the page loads, at ${widths.join(' and ')} px wide.`,
        r.route
      )
      for (const { cause, lines } of moved) {
        print(cause, 4)
        for (const line of lines) print(line, 6)
      }
      if (moved.length > 0 && unfinished) print(unfinished, 4)
      if (moved.length > 0) {
        // The load was held at what is prerendered, so this is not an effect
        // of the dev server. Without Cache Components a static page can stream
        // in development only.
        if (cacheComponents) {
          print(
            r.layoutHasParams
              ? 'This can happen in production too, at least on the first visit to a URL that was not built ahead.'
              : 'This can happen in production too.',
            4
          )
        }
        const fallbacks = r.layout.some(({ causes }) =>
          causes.some(({ fallback }) => fallback !== undefined)
        )
        print(
          `${fallbacks ? 'Give the fallback the size of its content' : 'Keep the space free from the start'}: https://nextjs.org/docs/app/guides/streaming#cls-cumulative-layout-shift`,
          4
        )
        again('layout', [opened])
      }
    }

    if (r.instant) {
      const { summary, lines } = describeInstant(r.instant, opened)
      const status =
        r.instant.blocking === 'blocks' ||
        (!r.instant.changed &&
          r.instant.blocking === undefined &&
          r.instant.ended === undefined &&
          !r.instant.failed)
          ? 'WARNING'
          : 'INFO'
      row(status, 'instant', summary, r.route)
      for (const line of lines) {
        // What to do about it is the same for every page: once is enough.
        if (status === 'INFO' && /^(To show|Guide)/.test(line)) {
          if (advised.has(line)) continue
          advised.add(line)
        }
        print(line, 4)
      }
      if (status !== 'INFO') again('instant', [opened])
    }

    if (r.requests && (r.requests.fetches.length > 0 || only === 'requests')) {
      const { summary, lines } = printableRequests(r.requests)
      row('INFO', 'requests', summary)
      for (const line of lines) print(line, 4)
    }
  }
  if (
    result.buildErrors.length +
      result.otherErrors.length +
      result.otherRequests.length +
      result.configErrors.length >
      0 ||
    result.lint
  )
    print('')
  if (result.lint) {
    const { lint } = result
    const { summary, lines } = describeLint(lint)
    const status =
      lint.status === 'checked' && lint.errors.length > 0
        ? 'ERROR'
        : lines.length > 0 || lint.status === 'failed'
          ? 'WARNING'
          : lint.status === 'checked'
            ? 'OK'
            : 'INFO'
    row(status, 'lint', summary)
    for (const line of lines) print(line, 4)
    if (status === 'ERROR' || status === 'WARNING') again('lint', [])
  }
  for (const message of result.buildErrors) {
    row('ERROR', 'build', 'The code does not compile.')
    print(message, 4)
    again(
      only,
      result.routes.map((r) => r.route)
    )
  }
  for (const e of result.otherErrors) {
    row('ERROR', 'errors', 'An error outside of the pages that were checked.')
    print(errorText(e), 4)
  }
  for (const e of result.otherRequests) {
    row(
      'WARNING',
      'errors',
      `A request${e.route === null ? '' : ` to ${e.route}`} that this check did not make failed while it ran. It came from a page's own server code, an open browser or another check.`,
      e.route ?? undefined
    )
    print(errorText(e), 4)
  }
  for (const { message } of result.configErrors) {
    // The first paragraph says what to set. The rest is in the link and in
    // the output of `next dev`.
    const [what, ...rest] = message.split(/\n\s*\n/)
    const link = rest.findLast((text) => text.startsWith('Learn more'))
    row('WARNING', 'config', what)
    if (link) print(link, 4)
  }

  if (result.browser === 'not found' || result.browser === 'failed') {
    print(
      `\nNot checked in a browser: ${
        result.browser === 'failed'
          ? `it did not start (${result.browserError})`
          : 'none was found'
      }. Install Chrome or set CHROME_PATH.`
    )
  }
  if (only === 'requests' && !result.requestsRecorded) {
    print(
      '\nRequests are not recorded. Set experimental.agentVerification or experimental.requestInsights in next.config to check them.'
    )
  }
  // The ones that were asked for are above, each with its reason.
  const asked = new Set(result.routes.map((r) => pathnameOf(r.route)))
  const others = result.notChecked.filter((route) => !asked.has(route))
  if (others.length > 0) {
    print(
      `\nNot asked for: ${count(others.length, 'other route')}, ${others.slice(0, ROUTES_SHOWN).join(' ')}${others.length > ROUTES_SHOWN ? ' …' : ''}`
    )
  }
  // `No errors.` is about what this command looked at. What it leaves to the
  // reader is named beside it, so that it does not stand in for trying the app.
  const opened = result.routes.filter((r) => r.outcome !== 'not checked')
  const clickable = opened.filter((r) => r.rendering !== 'static')
  const left: string[] = []
  if ((only === undefined || only === 'browser') && opened.length > 0) {
    left.push(
      `${bold('Use the app')} in a browser, or run its end-to-end tests: clicks, forms, flows across pages, and whether a change shows everywhere it should.`
    )
  }
  if (only === undefined && !withCookies && opened.length > 0) {
    const readers = opened.filter((r) => r.readsCookies)
    const cookieCommand = `${command(
      undefined,
      (readers.length > 0 ? readers : opened)
        .slice(0, ROUTES_SHOWN)
        .map((r) => r.path ?? r.route)
    )} --cookie "<name>=<value>"`
    left.push(
      readers.length > 0
        ? `${bold('Check what a signed-in user sees')}: these pages read cookies, and were opened without any. Sign in with a browser, copy the cookie, and run: ${cookieCommand}`
        : `${bold('Check the pages signed in')}, if the app has a sign-in: they were opened signed out. Run: ${cookieCommand}`
    )
  }
  if (only === undefined && cacheComponents && clickable.length > 0) {
    left.push(
      `${bold('See what a click shows')} on a link to the page, before its data is there. Add --from <page> to choose where it starts. Run: ${command(
        'instant',
        clickable.slice(0, ROUTES_SHOWN).map((r) => r.path ?? r.route)
      )}`
    )
  }
  const fetching = opened.filter((r) => r.requests && r.requests.fetches.length)
  if (only === undefined && fetching.length > 0) {
    left.push(
      `${bold('Check the caching')}: what a second visit fetches again. Run: ${command(
        'requests',
        fetching.slice(0, ROUTES_SHOWN).map((r) => r.path ?? r.route)
      )}`
    )
  }
  if (left.length > 0) {
    // What the browser was used for, so that it is neither scripted again nor
    // taken for a try of the app.
    print(
      result.routes.some((r) => r.browser)
        ? `\nThe pages were opened in a browser, to catch errors${only === undefined ? ' and layout shifts' : ''}. Still to do:`
        : '\nStill to do:'
    )
    for (const text of left) print(`- ${text}`, 2)
  }
  // What to act on, in one place: a long result is often read from its end.
  const named = (outcome: Outcome) =>
    result.routes.filter((r) => r.outcome === outcome).map((r) => r.route)
  const unseen = named('not checked')
  const pending = named('not finished')
  const total = result.routes.length
  print(
    [
      total > 0
        ? `\nChecked ${total - unseen.length} of ${count(total, 'page')}.`
        : '',
      unseen.length > 0 && `Not checked: ${unseen.join(', ')}.`,
      pending.length > 0 && `Not finished: ${pending.join(', ')}.`,
      errors.length > 0
        ? `${red('Errors')}: ${errors.join(', ')}.`
        : warnings.length === 0 &&
          (total === 0 || unseen.length < total) &&
          'No errors or warnings.',
      warnings.length > 0 && `Warnings: ${warnings.join(', ')}.`,
    ]
      .filter(Boolean)
      .join(' ')
  )
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`
