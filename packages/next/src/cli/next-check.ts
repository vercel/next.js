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
import { randomBytes } from 'node:crypto'
import { spawn, spawnSync, type ChildProcess } from 'child_process'
import {
  NEXT_HTML_REQUEST_ID_HEADER,
  NEXT_REQUEST_ID_HEADER,
} from '../client/components/app-router-headers'
import type { DevValidationStatus } from '../server/mcp/tools/next-instance-error-state'
import { readLockfileContent, parseDevServerInfo } from '../build/lockfile'
import { getProjectDir } from '../lib/get-project-dir'
import {
  PHASE_DEVELOPMENT_SERVER,
  PRERENDER_MANIFEST,
  REQUEST_INSIGHTS_DEV_ENDPOINT,
} from '../shared/lib/constants'
import { formatDuration } from '../shared/lib/format-duration'
import type { RequestInsightsSnapshot } from '../shared/lib/request-insights'
import {
  SLOW_REQUEST_MS,
  SLOW_WORK_MS,
  getCompileAttribution,
  getUniqueDisplayIds,
  isRequestInsightsSnapshot,
} from './next-request-insights'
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
import { printAndExit } from '../server/lib/utils'
import { bold, green, red, yellow } from '../lib/picocolors'

export type NextCheckOptions = {
  url?: string
  json?: boolean
  browser?: boolean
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

type SlowRequestFinding = {
  requestId: string
  durationMs: number
  compileMs?: number
  slowestWorkMs?: number
}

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
  /** From the browser pass: what the page warned about in the console. */
  warnings?: string[]
  /**
   * Recorded by Request Insights when the route's server work (excluding
   * cold compilation) exceeded the slow-request threshold. Does not fail
   * the check.
   */
  slowRequest?: SlowRequestFinding
}

export type CheckResult = {
  ok: boolean
  devServer: 'running' | 'started'
  routes: RouteResult[]
  buildErrors: string[]
  configErrors: ConfigErrors
  /** Server errors that no checked route was rendering. */
  otherErrors: CheckError[]
  /**
   * `not found`: no browser to load the pages in. `failed`: the browser that
   * was found did not start, which `browserError` explains.
   */
  browser: 'checked' | 'skipped' | 'not found' | 'failed' | 'no page'
  browserError?: string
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

const DEV_SERVER_START_TIMEOUT_MS = 60_000
const ROUTE_TIMEOUT_MS = 60_000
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

// How many of the checked pages are named in full for a browser to open.
const PAGES_SHOWN = 3

// The docs pages a clean result links: only where a line names an API or a
// tool that needs explaining.
const DOCS = 'https://nextjs.org/docs/app'
const REACT_DOC = `${DOCS}/guides/ai-agents/react-introspection`
const INSTANT_DOC = `${DOCS}/guides/testing/playwright`
// What works in development and what needs a build.
const BUILD_DOC = `${DOCS}/api-reference/cli/next#development-or-a-production-build`

/**
 * `next check route [paths...]`: requests the given paths from the dev server,
 * loads each in a headless browser and reports what was recorded for each.
 * Uses the running dev server of the project, or starts one for the duration
 * of the check. A clean result ends with what it did not cover: the app's
 * other routes, and layout and interactions, which are tested on the dev
 * server. It does not mention building, so it is not read as a cue to build:
 * the one final build is asked for in AGENTS.md.
 * Requesting every route from a dev server compiles them one by one, so there
 * is no way to ask for all of them: a path is always given, and the build is
 * what covers every route.
 */
export async function nextCheck(
  options: NextCheckOptions,
  routes: string[],
  directory: string | undefined
): Promise<void> {
  if (routes.length === 0) {
    return printAndExit(
      `Pass the paths your change affects, such as next check route /dashboard /settings. What a check covers and what needs a production build: ${BUILD_DOC}`,
      // 2 is a mistake in the command, 1 is errors found in the application.
      2
    )
  }
  const projectDir = getProjectDir(directory)
  // A signal, such as the one a timeout sends, ends the process without its
  // `exit` listeners, which stop the dev server and the browsers started here.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => process.exit(signal === 'SIGINT' ? 130 : 143))
  }
  const config = await projectConfig(projectDir)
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
  let result: CheckResult
  // Where the app's pages are, when the dev server was already running: it
  // is still there after the check, for a browser to open them in.
  let pagesAt: string | undefined
  try {
    const ready = existing
      ? { url: existing, state: 'running' as const }
      : waitForDevServer(child!, config.lockfile)
    const executable =
      options.browser === false ? null : findBrowser(projectDir)
    // Warm Chromium in parallel with startup and compilation. Navigation
    // still waits for the server's own findings.
    if (executable) chromium = launchBrowser(executable)
    const server = await ready
    if (existing) {
      pagesAt = new URL(config.basePath, server.url).href.replace(/\/$/, '')
    }
    result = await checkRoutes(
      server.url,
      routes,
      server.state,
      path.dirname(config.lockfile),
      executable === null ? null : chromium,
      config.basePath,
      config.app
    )
  } finally {
    stop()
    await Promise.all([chromium?.close(), child && waitForExit(child)])
    process.off('exit', stop)
  }

  if (options.json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    printResult(
      result,
      [
        'next check route',
        ...routes.map(shellArg),
        directory && shellArg(directory),
        options.url && `--url ${shellArg(options.url)}`,
        options.browser === false && '--no-browser',
      ]
        .filter(Boolean)
        .join(' '),
      pagesAt,
      directory,
      options.url
    )
  }
  process.exit(result.ok ? 0 : 1)
}

// The results whose path answered with a page: what a browser can open.
const answeredWithPage = new WeakSet<RouteResult>()
// Short, unambiguous Request Insights IDs for terminal hints; JSON keeps the full ID.
const slowRequestDisplayIds = new WeakMap<SlowRequestFinding, string>()

// A path as it can be pasted into a shell: `?`, `[` and `&` are quoted.
function shellArg(value: string): string {
  return /^[\w/.:=@%+,-]+$/.test(value)
    ? value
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
  devServer: CheckResult['devServer'],
  distDir: string,
  /** `null`: not asked for. `undefined`: none found. */
  browser: ReturnType<typeof launchBrowser> | null | undefined,
  /** The app's `basePath`: routes are named without it. */
  basePath = '',
  app: AppConfig = { rewrites: [] }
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
        Accept: 'text/html',
        ...(requestId && {
          [NEXT_REQUEST_ID_HEADER]: requestId,
          [NEXT_HTML_REQUEST_ID_HEADER]: requestId,
        }),
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(ROUTE_TIMEOUT_MS),
    }).then(
      async (response) => {
        // Read the whole stream: errors after the shell are part of the route.
        // Its bytes are not kept: a download or a long stream is not held in
        // memory.
        const complete = await (async () => {
          const reader = response.body?.getReader()
          if (!reader) return true
          while (!(await reader.read()).done);
          return true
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
        return { status: response.status, location, complete, document }
      },
      () => null
    )
  }

  // `trailingSlash` redirects a path to the same page with or without its
  // final slash: that is still this route, so it is followed.
  const samePage = (location: string | null | undefined, pathname: string) => {
    if (!location) return undefined
    const to = new URL(location, devServerUrl)
    return to.origin === devServerUrl.origin &&
      pathnameOf(to.pathname) === pathnameOf(withBasePath(pathname))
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

  const results: RouteResult[] = []
  const requests: {
    result: RouteResult
    started: number
    requestId: string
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
              ? `requesting it to find its ${generates} paths answered ${discovery.get(pattern)}, so there is no path to check. Pass a path: next check route /blog/hello`
              : `no ${generates} paths. Pass a path: next check route /blog/hello`,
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
      else if (response?.document) {
        documents.add(result)
        answeredWithPage.add(result)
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
        // A rewrite sent this path to a Pages Router route: the 404 is that
        // route's own answer. The App Router records the route it rendered,
        // which is looked at afterwards; the Pages Router records none.
        !app.rewrites.some((rewrite) => {
          const sentTo = rewrittenTo(
            rewrite,
            unlocalized(pathname),
            devServerUrl.host
          )
          return (
            sentTo !== undefined &&
            pagesRoutes.has(routeServing(sentTo, allRoutes) ?? '')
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
      requests.push({ result, started, requestId })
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
  if (browser && pages.length) {
    const logFile = path.join(distDir, 'logs', 'next-development.log')
    for (let i = 0; i < pages.length; i += MAX_CONCURRENCY) {
      const group = pages.slice(i, i + MAX_CONCURRENCY)
      const findings = await checkInBrowser(
        browser,
        devServerUrl,
        group.map((result) => withBasePath(result.path ?? result.route)),
        logFile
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
        result.errors.push(...found.errors)
        result.warnings = found.warnings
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
  const byId = new Map(requests.map((r) => [r.requestId, r.result]))
  const ofRequest = (error: ServerError) => byId.has(error.requestId ?? '')
  const serverErrors = [...(errors.serverErrors ?? [])].sort(
    (a, b) => Number(ofRequest(b)) - Number(ofRequest(a))
  )
  for (const error of serverErrors) {
    if (before.has(errorKey(error))) continue
    if (discoveryIds.has(error.requestId ?? '')) continue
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
      add(direct.errors, entry)
      continue
    }
    const recorded = Date.parse(error.timestamp)
    const ofRoute = requests.filter((r) => {
      // A path given with a query or a final slash: the error carries the
      // route alone.
      const asked = pathnameOf(r.result.path ?? r.result.route)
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
    const owner =
      (
        ofRoute.find((r) =>
          r.result.errors.some((e) => e.message === error.message)
        ) ??
        ofRoute.findLast((r) => r.started <= recorded) ??
        ofRoute[0]
      )?.result ??
      // An error of a route that was not asked for, such as an API route a
      // page fetched: with one request it is that request's, with several it
      // is nobody's in particular.
      (error.route !== null && requests.length === 1
        ? requests[0].result
        : undefined)
    add(owner ? owner.errors : otherErrors, entry)
  }

  // How each page rendered, plus Request Insights timings when enabled.
  // Rendering is recorded when validation starts, before the errors above
  // settle, and only a render of this check counts: an entry from before
  // the request says nothing about the code as it is now.
  const [{ routes: renderings = [] }, requestInsights] = await Promise.all([
    callTool<RouteInfoOutput>(devServerUrl, 'get_route_info'),
    loadRequestInsights(devServerUrl),
  ])
  if (requestInsights) {
    const displayIds = getUniqueDisplayIds(requestInsights.requests)
    for (const { result, requestId } of requests) {
      if (
        result.redirect !== undefined ||
        result.status === null ||
        result.status >= 500
      ) {
        continue
      }
      // Use the latest page request with this htmlRequestId so a trailingSlash
      // redirect inspects the rendered response rather than the redirect.
      const insight = requestInsights.requests.findLast(
        (entry) =>
          entry.kind === 'request' &&
          entry.htmlRequestId === requestId &&
          entry.durationMs !== undefined
      )
      if (!insight || insight.durationMs === undefined) continue
      if (insight.durationMs <= SLOW_REQUEST_MS) continue
      const attribution = getCompileAttribution(insight)
      if (attribution) {
        const nonCompileMs = insight.durationMs - attribution.compileMs
        if (
          attribution.slowestWorkMs <= SLOW_WORK_MS &&
          nonCompileMs <= SLOW_REQUEST_MS
        ) {
          continue
        }
      }
      const finding: SlowRequestFinding = {
        requestId: insight.requestId,
        durationMs: insight.durationMs,
        ...(attribution && { compileMs: attribution.compileMs }),
        ...(attribution &&
          attribution.slowestWorkMs > SLOW_WORK_MS && {
            slowestWorkMs: attribution.slowestWorkMs,
          }),
      }
      slowRequestDisplayIds.set(
        finding,
        displayIds.get(insight) ?? insight.requestId
      )
      result.slowRequest = finding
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
      result.rendering = entry.rendering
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

  // The Pages Router records no route for a render. A path that is no route
  // of its own and that a rewrite sends to a Pages Router route was served
  // by that route.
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
      const sentTo = rewrittenTo(rewrite, asked, devServerUrl.host)
      const route =
        sentTo === undefined ? undefined : routeServing(sentTo, appRoutes)
      if (route !== undefined && pagesRoutes.has(route)) {
        result.servedBy = route
        break
      }
    }
  }

  const buildErrors = (errors.buildErrors ?? []).map((e) => e.message)
  const configErrors = errors.configErrors ?? []
  // A path given for a dynamic route covers the route's pattern.
  // A route that was skipped for having no path was not checked.
  const covered = new Set(
    routes
      .filter((_, index) => results[index]?.skipped === undefined)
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
    ...(browser &&
      pages.length > 0 &&
      browserState.error === undefined && { browserFindings, browserMs }),
  }
}

/** Whether `pathname` is a path of the dynamic route `pattern`. */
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
  host: string
): string | undefined {
  try {
    const params = getPathMatch(rewrite.source)(pathnameOf(asked))
    if (params === false || !rewrite.destination.startsWith('/')) {
      return undefined
    }
    if (rewrite.has || rewrite.missing) {
      // A check sends no cookies and no headers of the app's own.
      const query = Object.fromEntries(
        new URL(asked, 'http://n').searchParams.entries()
      )
      if (
        matchHas({ headers: { host } }, query, rewrite.has, rewrite.missing) ===
        false
      ) {
        return undefined
      }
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
      if (executable && existsSync(executable)) return executable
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

/**
 * The Chromium builds `playwright install` downloaded, newest first, a full
 * browser before a headless shell. Read from Playwright's browser folder, so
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
        if (executable) return executable
      }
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

/** Reads retained Request Insights when enabled on the dev server. */
async function loadRequestInsights(
  devServerUrl: URL
): Promise<RequestInsightsSnapshot | undefined> {
  try {
    const response = await fetch(
      new URL(REQUEST_INSIGHTS_DEV_ENDPOINT, devServerUrl),
      { signal: AbortSignal.timeout(TOOL_TIMEOUT_MS) }
    )
    if (!response.ok) return undefined
    const data: unknown = await response.json()
    return isRequestInsightsSnapshot(data) ? data : undefined
  } catch {
    return undefined
  }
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
    signal: AbortSignal.timeout(TOOL_TIMEOUT_MS),
  }).catch((error) =>
    printAndExit(
      error?.name === 'TimeoutError'
        ? `The dev server at ${devServerUrl.origin} did not answer ${name} within ${TOOL_TIMEOUT_MS / 1000} s.`
        : `Could not reach the dev server at ${devServerUrl.origin}: ${error.message}` +
            // Node does not trust the self-signed certificate of
            // `next dev --experimental-https`.
            (devServerUrl.protocol === 'https:'
              ? '\nThe dev server uses HTTPS, and next check cannot verify a self-signed certificate. Run next dev without --experimental-https for the check.'
              : '')
    )
  )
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
  app: AppConfig
}

/** What a check needs to know about how the app routes a path. */
type AppConfig = {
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
        'next check timed out starting a dev server.\n\n' + output.trim()
      )
    }, DEV_SERVER_START_TIMEOUT_MS)
    child.once('error', (error) => printAndExit(error.message))
    const onExit = () => {
      clearTimeout(timer)
      const url = findDevServer(lockfile)
      if (url) resolve({ url, state: 'running' })
      else
        printAndExit(
          'next check could not start a dev server.\n\n' + output.trim()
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

const rendering = (r: RouteResult) =>
  r.rendering ? `  ${RENDERINGS[r.rendering]}` : ''

function errorText(error: CheckError): string {
  const message = `${error.name}: ${error.message}`
  if (!error.stack) return message
  if (error.stack.startsWith(message)) return error.stack.trimEnd()
  return `${message}\n${error.stack.trimEnd()}`
}

function formatSlowRequest(
  finding: SlowRequestFinding,
  devServer: CheckResult['devServer'],
  directory?: string,
  url?: string
): string {
  const details = [formatDuration(finding.durationMs)]
  if (finding.compileMs !== undefined) {
    const work =
      finding.slowestWorkMs !== undefined
        ? `${formatDuration(finding.slowestWorkMs)} fetch/app work`
        : `${formatDuration(Math.max(0, finding.durationMs - finding.compileMs))} server work`
    details.push(`${formatDuration(finding.compileMs)} compile, ${work}`)
  }
  const summary = `Slow server request (${details.join('; ')})`
  if (devServer !== 'running') {
    return `${summary}. Start next dev to inspect the full trace with next experimental-request-insights.`
  }
  const displayId = slowRequestDisplayIds.get(finding) ?? finding.requestId
  const inspect = [
    'next experimental-request-insights get',
    shellArg(displayId),
    directory && shellArg(directory),
    url && `--url ${shellArg(url)}`,
  ]
    .filter(Boolean)
    .join(' ')
  return `${summary}: run ${inspect}`
}

function printResult(
  result: CheckResult,
  command: string,
  /** The origin and base path of a dev server that keeps running. */
  pagesAt?: string,
  directory?: string,
  url?: string
) {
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
    if (r.slowRequest !== undefined) {
      console.log(
        `    ${formatSlowRequest(r.slowRequest, result.devServer, directory, url)}`
      )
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
    } else if (result.browser === 'failed') {
      console.log(
        `The browser did not start (${result.browserError}): hydration and client errors were not checked. Install Chrome or set CHROME_PATH.`
      )
    }
  }
  if (!result.ok) return

  // Say what was looked at: "no errors" alone reads as the whole app being
  // fine. Then what was not, once, with where each of those is looked at.
  // Not steps to work through: most changes need only some of them.
  const checked = ['server errors']
  if (result.routes.some((r) => r.validation !== undefined))
    checked.push('Cache Components validation')
  const left: string[] = []
  if (result.browser === 'checked') {
    checked.push(
      `hydration and client errors in a headless browser (${Math.max(1, Math.round((result.browserMs ?? 0) / 1000))} s, --no-browser skips it)`
    )
  } else {
    left.push(
      `Hydration and client errors: ${
        result.browser === 'skipped'
          ? '--no-browser'
          : result.browser === 'no page'
            ? 'no path answered with a page to load'
            : result.browser === 'failed'
              ? `the browser did not start (${result.browserError}). Install Chrome or set CHROME_PATH`
              : 'no browser found. Install Chrome or set CHROME_PATH'
      }.`
    )
  }
  console.log(`\nChecked: ${checked.join(', ')}.`)
  console.log(`Run ${command} again after your next change.`)

  if (result.notChecked.length > 0) {
    const count = result.notChecked.length
    // A pattern is not a path to request: the example names pages as they are.
    const example = result.notChecked
      .filter((r) => !r.includes('['))
      .slice(0, 2)
    left.push(
      `${count} other ${count === 1 ? 'route' : 'routes'}. Check any your change affects` +
        (example.length > 0
          ? `, for example next check route ${example.map(shellArg).join(' ')}`
          : '.')
    )
  }
  // Whichever browser the agent already has: a built-in one, or browser
  // automation. With a dev server that stays up, the pages are named in full,
  // so there is no port to find.
  // Only what answered with a page: a redirect or a Route Handler is not
  // something to look at.
  const opened = result.routes.filter((r) => answeredWithPage.has(r))
  const pages =
    pagesAt === undefined
      ? []
      : opened.slice(0, PAGES_SHOWN).map((r) => pagesAt + (r.path ?? r.route))
  if (opened.length > 0) {
    left.push(
      `Layout and interactions. Test them on next dev, not on next start: open ${pages.length > 0 ? pages.join(' ') : 'the pages'} in the browser you already have, built in or browser automation. The dev server prints the errors and warnings of the pages you open.`
    )
  }
  if (result.routes.some((r) => r.validation !== undefined)) {
    left.push(
      `What a route's prefetch contains: instant() from @next/playwright. ${INSTANT_DOC}`
    )
  }
  // Nothing about building, so that a clean result is not read as a cue to
  // build. When to build is in the agent rules.
  console.log('\nNot covered:')
  for (const item of left) {
    console.log(`  - ${item}`)
  }
  // Named so that an agent knows it exists and what it is for. It is not
  // installed with Next.js, and nothing here runs it.
  console.log(
    `For React components and Suspense boundaries: agent-browser, if it is installed. ${REACT_DOC}`
  )
}
