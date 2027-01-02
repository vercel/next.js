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
import {
  cookieHeader,
  cookiesFor,
  isCookieFile,
  readCookies,
  type CheckCookie,
} from './next-check-cookies'
import { Telemetry } from '../telemetry/storage'
import { eventCheck } from '../telemetry/events/check'
import { randomBytes } from 'node:crypto'
import { spawn, spawnSync, type ChildProcess } from 'child_process'
import { stripVTControlCharacters } from 'util'
import { NEXT_REQUEST_ID_HEADER } from '../client/components/app-router-headers'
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
  /** The cookies the paths are opened with: `name=value`, or a file of them. */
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
  /** When each route last called `cookies()`. */
  cookieReads?: Record<string, number>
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

type RouteInfo = {
  pathname: string
  route: string | null
  rendering: RouteRendering
  /** When the dev server recorded it, as an ISO date. */
  timestamp: string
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
  /** Set when what moved is on a page of a route with params. */
  layoutHasParams?: true
  /** The window widths at which the page had not finished loading. */
  layoutUnsettled?: number[]
  /** Set when the page showed an error instead of its content. */
  layoutFailed?: true
  /** Why the browser could not finish checking this page. */
  layoutError?: string
  browserCheckError?: string
  instantError?: string
  /** Set when nothing of the page shows until its data arrives. */
  emptyShell?: true
  /** What a navigation to the page shows right away, with Cache Components. */
  instant?: Instant
  /** What the page fetched on the server. Absent when that is not recorded. */
  requests?: PageRequests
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
  /** What the project's own linter found. */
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
// then costs the wait once for several, not once per route.
const MAX_CONCURRENCY = 4
/** How many pages `instant` looks at for a link, before it does without. */
const MAX_SOURCES = 4
// A check that takes longer than this says that it is still running.
const PROGRESS_AFTER_MS = 5000

/**
 * `next experimental-check [check] <paths...>`: requests the given paths from the dev server
 * and reports what Next.js knows about each. Every check runs unless one is
 * named, which is for iterating on a finding: the result ends with the command
 * that checks the pages with findings again.
 * Uses the running dev server of the project, or starts one for the duration
 * of the check. Requesting every route from a dev server compiles them one by
 * one, so a path is always given.
 */
export async function nextCheck(
  options: NextCheckOptions,
  /** The one check to run. Without it, all of them. */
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
  // stdout is for the result. What the project's config prints goes to stderr.
  const writeResult = process.stdout.write.bind(process.stdout)
  process.stdout.write = process.stderr.write.bind(process.stderr)
  const projectDir = getProjectDir(directory)
  // A signal, such as the one a timeout sends, ends the process without its
  // `exit` listeners, which stop the dev server and the browsers started here.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => process.exit(signal === 'SIGINT' ? 130 : 143))
  }
  const started = Date.now()
  let given: CheckCookie[] = []
  if (only !== 'lint') {
    try {
      given = readCookies(options.cookie)
    } catch (error) {
      return printAndExit((error as Error).message, 2)
    }
  }
  const progress = options.json ? undefined : reportProgress(routes.length)
  const config = await projectConfig(projectDir)
  const distDir = path.dirname(config.lockfile)
  if (only === 'lint') doing = 'linting'
  const [pages, lint] = await Promise.all([
    only === 'lint'
      ? undefined
      : checkPages(options, only, routes, projectDir, config, given),
    runs(only, 'lint')
      ? checkLint(projectDir, distDir, only === undefined)
      : undefined,
  ])
  progress?.()
  const result: CheckResult = {
    ...(pages?.result ?? NO_PAGES),
    ...(lint && { lint }),
    ok:
      (pages?.result.ok ?? true) &&
      !(lint?.status === 'checked' && lint.errors.length > 0),
  }
  recordUsage(projectDir, distDir, only, routes.length, started, result)

  if (options.json) {
    writeResult(JSON.stringify(result, null, 2) + '\n')
  } else {
    if (result.browserSandbox === false) {
      console.warn(
        'Chromium could not start its sandbox here, so pages were opened without it.'
      )
    }
    const fileArg = (file: string) =>
      process.platform === 'win32' ? `"${file}"` : shellArg(file)
    const command = (check: CheckName | undefined, paths: string[]) =>
      [
        'next experimental-check',
        check,
        ...paths.map(shellArg),
        directory && fileArg(directory),
        // The rest is about pages, which lint does not open.
        ...(check === 'lint'
          ? []
          : [
              ...(options.width ?? []).map((width) => `--width ${width}`),
              options.from && `--from ${shellArg(options.from)}`,
              // Named without their values: the output of a check is kept in logs.
              ...(options.cookie ?? []).map((cookie) =>
                isCookieFile(cookie)
                  ? `--cookie ${fileArg(cookie)}`
                  : `--cookie "${cookie.slice(0, cookie.indexOf('='))}=<value>"`
              ),
              options.url && `--url ${shellArg(options.url)}`,
            ]),
      ]
        .filter(Boolean)
        .join(' ')
    writeResult(
      formatResult(
        result,
        pages?.devServerUrl,
        only,
        command,
        given.length > 0,
        config.app.cacheComponents
      ) + '\n'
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

/** What a long check is doing, for the line that says it still runs. */
let doing = 'loading the config'

/** Says on stderr that a long check still runs. Returns how to stop that. */
function reportProgress(total: number) {
  const started = Date.now()
  const say = () => {
    const seconds = Math.round((Date.now() - started) / 1000)
    process.stderr.write(
      `Still checking${total > 0 ? ` ${count(total, 'page')}` : ''} (${seconds} s): ${doing}…\n`
    )
  }
  const timer = setTimeout(say, PROGRESS_AFTER_MS)
  timer.unref()
  return () => clearTimeout(timer)
}

/** Counts of what a run found, sent without holding up the exit. */
function recordUsage(
  dir: string,
  distDir: string,
  only: CheckName | undefined,
  pathCount: number,
  started: number,
  result: CheckResult
) {
  try {
    const sum = (of: (route: RouteResult) => number) =>
      result.routes.reduce((total, route) => total + of(route), 0)
    const browserErrorCount = sum(
      (r) => r.errors.filter((e) => e.source === 'browser').length
    )
    const lint = result.lint?.status === 'checked' ? result.lint : undefined
    new Telemetry({ distDir, skipNotify: true }).flushDetached({
      mode: 'dev',
      dir,
      events: [
        eventCheck({
          check: only ?? 'default',
          pathCount,
          durationMilliseconds: Date.now() - started,
          browserFound:
            result.browser === 'skipped'
              ? null
              : result.browser !== 'not found',
          errorCount:
            sum((r) => r.errors.length) -
            browserErrorCount +
            result.buildErrors.length +
            result.otherErrors.length,
          browserErrorCount,
          consoleWarningCount: sum((r) => r.warnings?.length ?? 0),
          layoutShiftCount: sum((r) => describeMoved(r.layout ?? []).length),
          emptyShellCount: sum((r) => (r.emptyShell ? 1 : 0)),
          lintErrorCount: lint?.errors.length ?? 0,
          lintWarningCount: lint?.warnings.length ?? 0,
        }),
      ],
    })
  } catch {
    // Telemetry never fails a check.
  }
}

/** Checks the pages on the project's dev server, or on one started for it. */
async function checkPages(
  options: NextCheckOptions,
  only: CheckName | undefined,
  routes: string[],
  projectDir: string,
  config: ProjectConfig,
  given: CheckCookie[]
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
    // Warm Chromium in parallel with startup and compilation.
    if (executable) chromium = launchBrowser(executable)
    doing = 'starting the dev server'
    const server = await ready
    const cookies = cookiesFor(given, server.url.hostname)
    if (given.length > 0 && cookies.length === 0) {
      printAndExit(
        `None of the cookies in the --cookie file is for ${server.url.hostname}.`,
        2
      )
    }
    chromium?.useCookies(server.url.origin, cookies)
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
  // These describe a page more than they judge it.
  only === undefined
    ? check !== 'instant' && check !== 'requests'
    : only === check

// A path as it can be pasted into a shell: `?`, `[` and `&` are quoted.
function shellArg(value: string): string {
  if (/^[\w/.:=@%+,-]+$/.test(value)) return value
  // Single quotes do not quote in cmd.exe. What double quotes leave active in
  // cmd.exe or PowerShell is percent-encoded, which a path can be.
  return process.platform === 'win32'
    ? `"${value.replace(/[^ -~]|["$`\\]/gu, encodeURIComponent)}"`
    : `'${value.replace(/'/g, "'\\''")}'`
}

/**
 * Runs at most `MAX_CONCURRENCY` tasks at a time, in the order they came: the
 * next starts as soon as one ends. Keeps compilation and browser memory bounded.
 */
function createPool() {
  let active = 0
  const waiting: (() => void)[] = []
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active < MAX_CONCURRENCY) active++
    else await new Promise<void>((resolve) => waiting.push(resolve))
    try {
      return await task()
    } finally {
      // The slot goes to the next one directly, so none can slip in.
      const next = waiting.shift()
      if (next) next()
      else active--
    }
  }
}

/**
 * Visits every item, at most `MAX_CONCURRENCY` at a time. With `key`, items of
 * the same key are visited one after another, in order, while others go on.
 * An item without a key is visited alone.
 */
async function inPool<T>(
  items: T[],
  visit: (item: T, index: number) => Promise<void>,
  key?: (item: T, index: number) => string | undefined
) {
  const pending = items.map((item, index) => ({
    item,
    index,
    id: key?.(item, index),
  }))
  const active = new Set<Promise<void>>()
  const keys = new Set<string | undefined>()
  let alone = false
  const next = () => {
    if (alone || pending.length === 0) return -1
    if (!key) return 0
    if (pending[0].id === undefined) return active.size === 0 ? 0 : -1
    for (const [at, { id }] of pending.entries()) {
      // Nothing overtakes an item that has to run alone.
      if (id === undefined) return -1
      if (!keys.has(id)) return at
    }
    return -1
  }
  const start = ({ item, index, id }: (typeof pending)[0]) => {
    keys.add(id)
    alone = key !== undefined && id === undefined
    const task: Promise<void> = visit(item, index).finally(() => {
      active.delete(task)
      keys.delete(id)
      alone = false
    })
    active.add(task)
  }
  while (pending.length > 0 || active.size > 0) {
    while (active.size < MAX_CONCURRENCY) {
      const at = next()
      if (at < 0) break
      start(pending.splice(at, 1)[0])
    }
    await Promise.race(active)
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
  /** The cookies every request for a page is made with. */
  given: CheckCookie[],
  /** The app's `basePath`: routes are named without it. */
  basePath = '',
  app: AppConfig = { rewrites: [], cacheComponents: false }
): Promise<CheckResult> {
  const cookies = cookieHeader(given)
  // A single path can start compiling before get_routes finishes scanning
  // the project. Multiple paths need that list up front to run side by side.
  const routeList = listRoutes(devServerUrl)
  // A Pages Router path can start with a locale, and a route's name has none.
  const unlocalized = (pathname: string) => withoutLocale(pathname, app.i18n)
  // The root of an app with a `basePath` is the base path itself: with a
  // final slash it redirects there, and would never be the page.
  const withBasePath = (pathname: string) =>
    basePath && /^\/($|[?#])/.test(pathname)
      ? basePath + pathname.slice(1)
      : basePath + pathname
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
        ...cookieHeader(given, url.pathname),
        ...(requestId &&
          (only === 'requests'
            ? requestIdHeaders(requestId)
            : { [NEXT_REQUEST_ID_HEADER]: requestId })),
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
  doing = 'looking up paths'
  await inPool(dynamicRoutes, async (route) => {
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
  // Pages that called `notFound()` after their shell had been sent.
  const notFoundPages = new Set<RouteResult>()
  const requests: {
    result: RouteResult
    started: number
    ended: number
    requestId: string
    rewritten: string | undefined
    /** The route that was expected to serve it, before it was requested. */
    key: string | undefined
  }[] = []
  // Errors read along the way, by key. The dev server keeps its latest errors
  // only: with many failing paths the first ones would be gone by the end.
  const collected = new Map<string, ServerError>()
  const collect = async () => {
    const { serverErrors = [] } = await callTool<ErrorsOutput>(
      devServerUrl,
      'get_errors',
      { scope: 'server' }
    )
    for (const error of serverErrors) collected.set(errorKey(error), error)
  }
  let uncollected = 0
  const collectSoon = async () => {
    if (++uncollected < MAX_CONCURRENCY) return
    uncollected = 0
    await collect()
  }
  // Not every error names its request. For those, paths of one route are
  // requested one after another, and a path that no route is known for alone.
  const batchRoutes = routes.length > 1 ? await routeList : []
  const batchNames = new Set(batchRoutes)
  const patterns = byPrecedence(
    batchRoutes.filter((route) => route.includes('['))
  )
  const keyOf = (route: string) => {
    const pathname = pathnameOf(unlocalized(route))
    return batchNames.has(pathname)
      ? pathname
      : patterns.find((pattern) => matchesPattern(pattern, pathname))
  }
  const keys = routes.map(keyOf)
  // How many requests of each route have yet to answer.
  const unanswered = new Map<string | undefined, number>()
  for (const key of keys) unanswered.set(key, (unanswered.get(key) ?? 0) + 1)

  // A browser that was found but does not start (not a browser, missing
  // libraries) says nothing about the app: its pass is not run, like having
  // no browser at all.
  const browserState: { error?: string } = {}
  const layoutPool = createPool()
  const layouts = new Map<RouteResult, Promise<void>>()
  let layoutStarted: number | undefined
  const watchLayout = (result: RouteResult) => {
    // The not-found page takes the place of the whole page.
    if (!browser || !runs(only, 'layout') || notFoundPages.has(result)) return
    if (layouts.has(result)) return
    const url = new URL(withBasePath(result.path ?? result.route), devServerUrl)
    const visits = widths.map((width) =>
      layoutPool(async () => {
        if (browserState.error !== undefined) return undefined
        layoutStarted ??= Date.now()
        try {
          const seen = await checkLayout(
            browser,
            url,
            width,
            app.cacheComponents,
            distDir
          )
          if (!seen.failed && !seen.settled)
            (result.layoutUnsettled ??= []).push(width)
          await collectSoon()
          return seen
        } catch (error) {
          // One page that the browser cannot handle does not end the check.
          if (browser.failure) browserState.error = browser.failure.message
          else result.layoutError ??= reasonOf(error)
          return undefined
        }
      })
    )
    const done = Promise.all(visits).then((seen) => {
      if (seen.some((visit) => visit?.failed)) {
        result.layoutFailed = true
        delete result.layoutUnsettled
        delete result.layoutError
        return
      }
      if (seen.some((v) => !v)) {
        delete result.layoutUnsettled
        return
      }
      result.layout = seen.flatMap((visit) => visit!.moved)
      if (seen.some((visit) => visit!.emptyShell)) result.emptyShell = true
      result.layoutUnsettled?.sort(
        (a, b) => widths.indexOf(a) - widths.indexOf(b)
      )
    })
    // Awaited further down: until then a rejection must not end the process.
    done.catch(() => {})
    layouts.set(result, done)
  }
  // How each page rendered. The dev server keeps the latest render of a path,
  // and the loads in a browser render it again, so it is read before those.
  const readRenderings = async () =>
    (await callTool<{ routes?: RouteInfo[] }>(devServerUrl, 'get_route_info'))
      .routes ?? []
  const renderingOf = (
    { result, started }: (typeof requests)[0],
    renderings: RouteInfo[]
  ) => {
    // Without the final slash a `trailingSlash` redirect adds: the dev server
    // records the pathname without it.
    const pathname = pathnameOf(result.path ?? result.route)
    // An entry from before the request says nothing about the code now.
    return renderings.find(
      (r) =>
        (r.pathname === pathname || r.pathname === basePath + pathname) &&
        Date.parse(r.timestamp) >= started
    )
  }
  const rendered = new Map<RouteResult, RouteInfo | undefined>()
  const early: Promise<void>[] = []
  const watchLayoutAfterRendering = async (each: (typeof requests)[0]) => {
    if (!browser || !runs(only, 'layout')) return
    if (runs(only, 'rendering')) {
      // Recorded while the request is validated.
      await settledErrors(devServerUrl, [each.requestId])
      rendered.set(each.result, renderingOf(each, await readRenderings()))
    }
    watchLayout(each.result)
  }
  // Pages whose layout waits for another request of the same route.
  const heldBack: (typeof requests)[0][] = []
  const watchLayoutEarly = () => {
    for (const each of heldBack.splice(0)) {
      if (unanswered.get(each.key)) heldBack.push(each)
      else {
        const started = watchLayoutAfterRendering(each)
        started.catch(() => {})
        early.push(started)
      }
    }
  }

  let answered = 0
  doing = `0 of ${routes.length} answered`
  const serve = async (route: string, index: number) => {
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
          sentTo !== undefined && routeServing(sentTo, allRoutes) !== undefined
        )
      })
    ) {
      result.errors.push({
        name: 'Error',
        message: 'The app has no page at this path.',
      })
    }
    results[index] = result
    const served = {
      result,
      started,
      ended: Date.now(),
      requestId,
      rewritten: response?.rewritten,
      key: keys[index],
    }
    requests.push(served)
    // What moves on a page can be watched while the others still answer.
    if (
      response?.complete &&
      response.status >= 200 &&
      response.status < 300 &&
      documents.has(result)
    )
      heldBack.push(served)
  }
  await inPool(
    routes,
    async (route, index) => {
      await serve(route, index)
      const key = keys[index]
      unanswered.set(key, unanswered.get(key)! - 1)
      doing = `${++answered} of ${routes.length} answered`
      watchLayoutEarly()
      if (answered < routes.length) await collectSoon()
    },
    (_, index) => keys[index]
  )

  const appRoutes = await routeList
  const known = routes.length > 1 ? batchNames : new Set(appRoutes)
  requests.sort((a, b) => a.started - b.started)
  const validationRequestIds = requests.map(({ requestId }) => requestId)
  let browserFindings = 0
  let browserMs = 0
  const pages = results.filter((result) => documents.has(result))
  doing = 'waiting for validation'
  let errors = await settledErrors(devServerUrl, validationRequestIds)
  const cookieReads = errors.cookieReads ?? {}
  await Promise.all(early)
  if (
    runs(only, 'rendering') &&
    requests.some((r) => !rendered.has(r.result))
  ) {
    const renderings = await readRenderings()
    for (const each of requests) {
      if (!rendered.has(each.result))
        rendered.set(each.result, renderingOf(each, renderings))
    }
  }
  const browserStarted = Date.now()
  // The server already says why these fail. A browser would only repeat it,
  // and the answer would come later.
  const failing = new Set(
    [...collected.values(), ...(errors.serverErrors ?? [])].map(
      ({ requestId }) => requestId
    )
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
  doing = 'loading pages in the browser'
  const openInBrowser = async () => {
    if (!browser || !toOpen.length || !runs(only, 'browser')) return
    const readState = sharedRead(() =>
      callTool<ErrorsOutput>(devServerUrl, 'get_errors')
    )
    await inPool(toOpen, async (result) => {
      if (browserState.error !== undefined) return
      const found = await checkInBrowser(
        browser,
        devServerUrl,
        withBasePath(result.path ?? result.route),
        serverLog,
        readState
      ).catch((error: Error) => {
        if (browser.failure) browserState.error = browser.failure.message
        else result.browserCheckError = reasonOf(error)
        return undefined
      })
      if (!found) return
      browserFindings += found.errors.length + found.warnings.length
      result.errors.push(
        ...found.errors.map((error) => ({
          ...error,
          source: 'browser' as const,
        }))
      )
      result.warnings = found.warnings
      result.browser = true
    })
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
  // Pages that answered otherwise are loaded now that the server is done.
  for (const result of toOpen) watchLayout(result)
  // Both open the pages, and neither changes what the other sees.
  await Promise.all([openInBrowser(), ...layouts.values()])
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
    await inPool(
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
          if (browser.failure) browserState.error = browser.failure.message
          else result.instantError = reasonOf(error)
        }
      },
      // Not two of one path at once: they would write the same screenshot.
      (result) => new URL(result.path ?? result.route, devServerUrl).pathname
    )
  }
  doing = 'finishing'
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
        recorded >= Math.min(browserStarted, layoutStarted ?? Infinity) &&
        ofRoute.some((r) => pages.includes(r.result))
      )
    ) {
      addOther(entry, error.route)
      continue
    }
    // Without a browser pass, what was recorded since the layout loads began
    // and names no request can come from those loads. It only counts for a
    // request that was still being answered.
    const fromLayout =
      browserMs === 0 &&
      layoutStarted !== undefined &&
      recorded >= layoutStarted
    if (fromLayout) {
      const during = (r: (typeof requests)[0]) =>
        r.started <= recorded && recorded <= r.ended
      const served = ofRoute.findLast(during)
      if (served) add(served.result.errors, entry)
      else if (ofRoute.length === 0 && requests.some(during)) {
        if (error.route !== null && appRoutes.includes(error.route))
          addOther(entry, error.route)
        else
          add(
            error.route !== null && requests.length === 1
              ? requests[0].result.errors
              : otherErrors,
            entry
          )
      }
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

  let requestsRecorded = false
  if (runs(only, 'requests')) {
    const recorded = await readRequests(devServerUrl)
    requestsRecorded = recorded !== undefined
    // A second request for the pages that fetched something says what of it is
    // made again. Not for one that failed: it would report its errors twice.
    const second = new Map<RouteResult, string>()
    await inPool(requests, async ({ result, requestId }) => {
      if (
        !documents.has(result) ||
        result.errors.length > 0 ||
        !recorded?.get(requestId)?.fetches.length
      )
        return
      const id = randomBytes(4).toString('hex')
      const response = await request(result.path ?? result.route, id)
      if (response?.status === result.status) second.set(result, id)
    })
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
    const route =
      result.servedBy ??
      routeServing(
        pathnameOf(unlocalized(result.path ?? result.route)),
        appRoutes
      )
    const entry = rendered.get(result)
    // A response that failed is not a rendering of the page, and a route that
    // failed validation does not build, so it has none to name.
    if (
      entry &&
      result.redirect === undefined &&
      result.status !== null &&
      result.status < 500 &&
      result.validation !== 'failed'
    ) {
      result.rendering = entry.rendering
      if (
        entry.route &&
        result.servedBy === undefined &&
        // The not-found page is no route of the app.
        known.has(entry.route)
      ) {
        const pathname = pathnameOf(result.path ?? result.route)
        if (entry.route !== pathname && !matchesPattern(entry.route, pathname))
          result.servedBy = entry.route
      }
    }
    if (route === undefined) continue
    if (result.layout?.length && route.includes('['))
      result.layoutHasParams = true
    if (
      result.redirect === undefined &&
      result.status !== null &&
      result.status < 500 &&
      // An earlier read says nothing about the code as it is now.
      (cookieReads[route] ?? 0) >= started
    )
      result.readsCookies = true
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
    // Validation already says that the page blocks, and how to fix it.
    if (result.outcome === 'failed') delete result.emptyShell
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

const reasonOf = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).split('\n')[0]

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

/** Lets callers that ask at about the same time share one read. */
function sharedRead<T>(read: () => Promise<T>) {
  let last: { at: number; value: Promise<T> } | undefined
  return () => {
    if (!last || Date.now() - last.at > 100)
      last = { at: Date.now(), value: read() }
    return last.value
  }
}

// Each context gets a unique fragment shared by its overlay and forwarded
// console messages. Even two queries on the same page can load together.
async function checkInBrowser(
  browser: ReturnType<typeof launchBrowser>,
  devServerUrl: URL,
  pathname: string,
  logFile: string,
  readState: () => Promise<ErrorsOutput>
): Promise<{ errors: CheckError[]; warnings: string[] }> {
  let offset = existsSync(logFile) ? statSync(logFile).size : 0
  const id = randomBytes(4).toString('hex')
  const marker = '#next-check-' + id
  const url = new URL(pathname, devServerUrl)
  // A fragment that was asked for follows the marker, and the page restores
  // it as it opens: a page can choose its first state from the fragment.
  url.hash = url.hash.length > 1 ? `${marker}~${url.hash.slice(1)}` : marker
  let connected = false
  let loaded = false
  let previous = ''
  let quietSince = 0
  let errors: CheckError[] = []
  const warnings = new Set<string>()
  function collectWarnings() {
    if (!existsSync(logFile) || statSync(logFile).size === offset) return
    const text = readFrom(logFile, offset)
    const complete = text.slice(0, text.lastIndexOf('\n') + 1)
    offset += Buffer.byteLength(complete)
    for (const line of complete.split('\n')) {
      if (!line) continue
      try {
        const row = JSON.parse(line)
        if (row.checkId !== id || row.source !== 'Browser') continue
        // Only this page's own output shows that it connected: the dev
        // server's `browserConnected` is true for any tab, of any page.
        connected = true
        if (row.level === 'WARN') {
          warnings.add(String(row.message))
          quietSince = Date.now()
        }
      } catch {}
    }
  }
  const deadline = Date.now() + BROWSER_TIMEOUT_MS
  const close = await browser.open(url.href)
  try {
    // The document being ready doesn't mean hydration has finished. Keep
    // observing the page for 600 ms after its last change. Activity in
    // unrelated tabs or in the server log must not restart this window.
    while (Date.now() < deadline) {
      if (browser.failure) throw browser.failure
      await new Promise((resolve) => setTimeout(resolve, 150))
      const state = await readState()
      collectWarnings()
      const loadedBefore = loaded
      loaded ||=
        state.loadedPages?.some((page) => page.endsWith(marker)) ?? false
      const session = (state.sessionErrors ?? []).filter((e) =>
        e.url.endsWith(marker)
      )
      connected ||= loaded || session.length > 0
      const current = JSON.stringify(session)
      if (!loadedBefore || current !== previous || !quietSince) {
        quietSince = Date.now()
      }
      if (current !== previous) {
        previous = current
        errors = []
        for (const { buildError, runtimeErrors } of session) {
          if (buildError)
            errors.push({ name: 'Build error', message: buildError })
          for (const e of runtimeErrors) {
            const stack = e.stack
              ?.map(
                ({ methodName, file, line, column }) =>
                  `    at ${methodName} (${file}${line == null ? '' : `:${line}`}${column == null ? '' : `:${column}`})`
              )
              .join('\n')
            errors.push({
              name: e.errorName,
              message: e.message,
              ...(stack && { stack }),
            })
          }
        }
      }
      if (loaded && Date.now() - quietSince >= 600) break
    }
  } finally {
    await close()
  }
  collectWarnings()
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

let lastToolCall: Promise<unknown> = Promise.resolve()

/**
 * Calls a tool of the dev server's MCP endpoint and parses its JSON text result.
 * One call at a time: the endpoint shares one MCP server between requests, and
 * when two overlap, the end of one can leave the other without an answer.
 */
function callTool<T>(
  devServerUrl: URL,
  name: string,
  args: Record<string, unknown> = {}
): Promise<T> {
  const call = lastToolCall.then(() => callToolNow<T>(devServerUrl, name, args))
  lastToolCall = call.catch(() => {})
  return call
}

async function callToolNow<T>(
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
      const text = stripVTControlCharacters(String(message))
        .replace(/^\s*⨯\s*/, '')
        .split('\n')[0]
      // The answer to a load that this check held.
      if (text.includes('This route has no static shell to display')) continue
      return text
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
  // `localhost` and not `127.0.0.1`: with the address, a rewrite in the proxy
  // is taken for one to another origin and goes through the proxy again.
  return spawn(
    process.execPath,
    [
      process.argv[1],
      'dev',
      projectDir,
      '--port',
      '0',
      '-H',
      'localhost',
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
            url: new URL('http://localhost:' + msg.port),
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

const GUIDES = 'https://nextjs.org/docs/app/guides'

function formatResult(
  result: CheckResult,
  /** Absent when only the linter ran. */
  devServerUrl: URL | undefined,
  only: CheckName | undefined,
  /** A command to run next, for one check or for all of them. */
  command: (check: CheckName | undefined, paths: string[]) => string,
  /** Whether the paths were opened with cookies. */
  withCookies: boolean,
  cacheComponents: boolean
): string {
  let out: string[] = []
  const print = (text: string, indent = 0) =>
    out.push(
      withoutTerminalControls(text).replace(/^(?=.)/gm, ' '.repeat(indent))
    )
  const errors: string[] = []
  const warnings: string[] = []
  const note = (status: Status, name: string, page?: string) => {
    const subject = page === undefined ? name : `${name} on ${page}`
    const list = status === 'ERROR' ? errors : warnings
    if ((status === 'ERROR' || status === 'WARNING') && !list.includes(subject))
      list.push(subject)
  }
  // Every finding has a line of the same form, with its own status: what a
  // line is about never depends on the lines around it.
  const statusLine = (status: Status, name: string, text: string) =>
    print(
      `${STATUS_COLOR[status](status.padEnd(8))} ${name.padEnd(10)} ${text}`,
      2
    )
  const row = (
    status: Status,
    name: string,
    text: string,
    /** The page it is about. Without it, it is about the project. */
    page?: string
  ) => {
    note(status, name, page)
    statusLine(status, name, text)
  }
  // What to check again once it is fixed.
  const again = new Set<string>()
  const againChecks = new Set<CheckName>()
  const found = (check: CheckName, r: RouteResult) => {
    againChecks.add(check)
    again.add(r.path ?? r.route)
  }
  // Advice that holds for several findings is given once.
  const advice = new Set<string>()

  // Layout findings by what they say, with the pages that have them.
  type Finding = ReturnType<typeof describeMoved>[0]
  const findings = new Map<RouteResult, Finding[]>()
  const pagesWith = new Map<string, RouteResult[]>()
  const keyOf = (finding: Finding) => JSON.stringify(finding)
  for (const r of result.routes) {
    const moved = describeMoved(r.layout ?? [])
    findings.set(r, moved)
    for (const finding of moved) {
      const key = keyOf(finding)
      pagesWith.set(key, [...(pagesWith.get(key) ?? []), r])
    }
    if (moved.length === 0) continue
    found('layout', r)
    // The load was held at what is prerendered, so this is not an effect
    // of the dev server. Without Cache Components a static page can stream
    // in development only.
    if (cacheComponents) {
      advice.add(
        r.layoutHasParams
          ? 'Layout shifts on pages with params can happen in production too, at least on the first visit to a URL that was not built ahead.'
          : 'Layout shifts can happen in production too.'
      )
    }
    const fallbacks = r.layout!.some(({ causes }) =>
      causes.some(({ fallback }) => fallback !== undefined)
    )
    advice.add(
      `${fallbacks ? 'Give the fallback the size of its content' : 'Keep the space free from the start'}: ${GUIDES}/streaming#cls-cumulative-layout-shift`
    )
  }
  const isShared = (finding: Finding) =>
    pagesWith.get(keyOf(finding))!.length > 1
  const printFinding = ({ cause, lines }: Finding) => {
    print(cause, 4)
    for (const line of lines) print(line, 6)
  }
  const blank = result.routes.filter((r) => r.emptyShell)
  const BLANK = 'Nothing of the page shows until its data arrives.'
  if (blank.length > 0) {
    for (const r of blank) found('layout', r)
    advice.add(
      `Wrap only what waits in <Suspense> and give it a fallback, so the rest shows at once: ${GUIDES}/instant-navigation`
    )
  }

  if (devServerUrl)
    print(
      (result.devServer === 'started'
        ? 'Dev server: none was running, so one was started for this check. It is stopped again.'
        : `Dev server: ${devServerUrl.origin}, already running.`) + '\n'
    )

  const redirected: string[] = []
  const signedOut: string[] = []
  let afterBlock = false
  for (const r of result.routes) {
    const head =
      `${bold(label(r))}  ${r.status ?? 'request failed'}` +
      (r.rendering ? `  ${RENDERINGS[r.rendering]}` : '')
    if (r.redirect !== undefined && r.errors.length === 0) {
      if (afterBlock) print('')
      afterBlock = false
      print(
        `${bold(r.route)}  ${r.status}, redirects to ${r.redirect}. Not checked.`
      )
      redirected.push(r.route)
      continue
    }
    if (r.outcome === 'not checked') {
      if (afterBlock) print('')
      afterBlock = false
      print(
        `${bold(r.route)}  ${r.status === null ? '' : `${r.status}. `}Not checked: ${r.skipped}`
      )
      continue
    }
    // The findings of this page, to know whether there are any.
    const before = out
    out = []
    const serverErrors = r.errors.filter((e) => e.source !== 'browser')
    const served = outcomeOf({ ...r, errors: serverErrors })
    if (served === 'failed' || served === 'not finished') {
      row(
        served === 'failed' ? 'ERROR' : 'PENDING',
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
      found('errors', r)
    }

    if (result.browser === 'checked' && r.browser) {
      const browserErrors = r.errors.filter((e) => e.source === 'browser')
      const consoleWarnings = r.warnings ?? []
      const seen = [
        browserErrors.length > 0 && count(browserErrors.length, 'error'),
        consoleWarnings.length > 0 &&
          count(consoleWarnings.length, 'console warning'),
      ].filter(Boolean)
      if (seen.length > 0) {
        row(
          browserErrors.length > 0 ? 'ERROR' : 'WARNING',
          'browser',
          `${seen.join(', ')}.`,
          r.route
        )
        for (const e of browserErrors) print(errorText(e), 4)
        for (const w of consoleWarnings) print(`Warning: ${w}`, 4)
        found('browser', r)
      }
    }

    if (r.emptyShell && blank.length === 1)
      row('WARNING', 'layout', BLANK, r.route)
    for (const [check, reason] of [
      ['browser', r.browserCheckError],
      ['layout', r.layoutError],
      ['instant', r.instantError],
    ] as const) {
      if (reason !== undefined)
        row(
          'INFO',
          check,
          `Not checked: the browser failed on this page (${reason}).`,
          r.route
        )
    }
    if (r.layoutFailed) {
      row(
        'INFO',
        'layout',
        'Not checked: the page shows an error instead of its content.',
        r.route
      )
    }
    const moved = findings.get(r)!
    const unfinished =
      r.layoutUnsettled &&
      `At ${r.layoutUnsettled.join(' and ')} px wide the page had not finished loading when this check stopped, so what moves later is not known.`
    const own = moved.filter((finding) => !isShared(finding))
    if (own.length > 0) {
      row('WARNING', 'layout', 'Content moves while the page loads.', r.route)
      own.forEach(printFinding)
      if (unfinished) print(unfinished, 4)
    } else if (unfinished) {
      row(
        'INFO',
        'layout',
        moved.length > 0
          ? unfinished
          : `Nothing moved while this check looked. ${unfinished}`,
        r.route
      )
    }
    if (r.instant) {
      const { summary, lines } = describeInstant(r.instant, r.path ?? r.route)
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
        if (/^(To show|Guide|Put what waits)/.test(line)) advice.add(line)
        else print(line, 4)
      }
      if (status !== 'INFO') found('instant', r)
    }
    if (r.requests) {
      const { summary, lines } = printableRequests(r.requests)
      row('INFO', 'requests', summary)
      for (const line of lines) print(line, 4)
    }
    // What a visitor with cookies gets was not loaded.
    if (r.readsCookies && !withCookies) signedOut.push(r.path ?? r.route)

    const block = out
    out = before
    if (block.length > 0) {
      if (out.at(-1) !== '' && !out.at(-1)?.endsWith('\n')) print('')
      print(head)
      out.push(...block)
      afterBlock = true
    } else {
      if (afterBlock) print('')
      afterBlock = false
      const elsewhere = moved.length > 0 || r.emptyShell
      print(
        `${head}  ${elsewhere ? `${yellow('WARNING')} (below)` : green('OK')}`
      )
    }
  }

  const shared = [...pagesWith.values()].filter((pages) => pages.length > 1)
  if (shared.length > 0 || blank.length > 1) {
    print('')
    const on = (pages: RouteResult[]) => {
      for (const r of pages) note('WARNING', 'layout', r.route)
      return pages.map((r) => r.route).join(', ')
    }
    if (blank.length > 1)
      statusLine(
        'WARNING',
        'layout',
        `Nothing shows until the data arrives on ${on(blank)}.`
      )
    for (const pages of shared) {
      statusLine(
        'WARNING',
        'layout',
        `Content moves while these pages load: ${on(pages)}.`
      )
      printFinding(
        findings.get(pages[0])!.find((f) => pagesWith.get(keyOf(f)) === pages)!
      )
    }
  }

  const { lint } = result
  let lintFound = false
  // Without ESLint there is nothing to say, unless it was asked for.
  const showLint = lint && (lint.status !== 'none' || only === 'lint')
  if (
    (showLint && result.routes.length > 0) ||
    result.buildErrors.length +
      result.otherErrors.length +
      result.otherRequests.length +
      result.configErrors.length >
      0
  )
    print('')
  if (lint && showLint) {
    const { summary, lines } = describeLint(lint)
    const status =
      lint.status === 'checked' && lint.errors.length > 0
        ? 'ERROR'
        : lines.length > 0 || lint.status === 'failed'
          ? 'WARNING'
          : lint.status === 'checked'
            ? lint.scope === 'changed' && lint.files === 0
              ? 'INFO'
              : 'OK'
            : 'INFO'
    row(status, 'lint', summary)
    for (const line of lines) print(line, 4)
    lintFound = status === 'ERROR' || status === 'WARNING'
  }
  for (const message of result.buildErrors) {
    row('ERROR', 'build', 'The code does not compile.')
    print(message, 4)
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

  if (advice.size > 0) {
    print('')
    for (const text of [...advice].sort()) print(text)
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
      '\nRequests are not recorded. Set experimental.requestInsights in next.config to check them.'
    )
  }

  const signIn = (paths: string[]) =>
    `add --cookie with a cookie file or "name=value" to: ${command(only, paths)}`
  if (redirected.length > 0 && !withCookies) {
    print(`\nIf a redirect needs a signed-in user, ${signIn(redirected)}`)
  }
  if (signedOut.length > 0) {
    print(
      `\n${signedOut.join(', ')} ${signedOut.length === 1 ? 'reads' : 'read'} cookies and ${signedOut.length === 1 ? 'was' : 'were'} checked without any. To check what a signed-in user, or one with items in a cart, sees, ${signIn(signedOut)}`
    )
  }
  // `No errors.` is about what this command looked at. What it leaves to the
  // reader is named beside it, so that it does not stand in for trying the app.
  const opened = result.routes.filter((r) => r.outcome !== 'not checked')
  if ((only === undefined || only === 'browser') && opened.length > 0) {
    print(
      '\nStill to do: try clicks, forms and flows in a browser, or run your browser tests on next dev.'
    )
    const clickable = opened.filter((r) => r.rendering !== 'static')
    if (only === undefined && cacheComponents && clickable.length > 0) {
      print(
        `To see what a click on a link shows: ${command(
          'instant',
          clickable.slice(0, 5).map((r) => r.path ?? r.route)
        )}`
      )
    }
  }

  // What to act on, in one place: a long result is often read from its end.
  const named = (outcome: Outcome) =>
    result.routes.filter((r) => r.outcome === outcome).map((r) => r.route)
  const unseen = named('not checked')
  const pending = named('not finished')
  const total = result.routes.length
  // Only the linter was asked for, and it did not run.
  if (total === 0 && lint?.status !== 'checked') return out.join('\n')
  print(
    '\n' +
      [
        total > 0 &&
          `Checked ${total - unseen.length} of ${count(total, 'page')}.`,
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
  const general = result.buildErrors.length + result.otherErrors.length > 0
  if (again.size > 0 || general || lintFound) {
    const order = result.routes
      .map((r) => r.path ?? r.route)
      .filter((page) => again.has(page))
    const checks = new Set(againChecks)
    if (lintFound) checks.add('lint')
    const next =
      general || (lintFound && again.size > 0)
        ? command(
            only,
            again.size > 0 ? order : result.routes.map((r) => r.route)
          )
        : lintFound
          ? command('lint', [])
          : command(
              only ?? (checks.size === 1 ? [...checks][0] : undefined),
              order
            )
    print(`After fixing, run: ${next}`)
  }
  return out.join('\n')
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`
