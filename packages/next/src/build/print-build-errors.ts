import {
  formatIssue,
  isRelevantWarning,
  renderStyledStringToErrorAnsi,
} from '../shared/lib/turbopack/utils'
import type { Issue, TurbopackResult } from './swc/types'
import * as Log from './output/log'

const STRICT_ROUTE_MATCHING_ISSUE_TITLES = new Set([
  'Interception routes must have a canonical route',
  'Parallel route slots cannot render the same URLs',
  'Unmatched app pages',
])

export function isStrictRouteMatchingIssue(issue: Issue): boolean {
  return (
    issue.severity === 'error' &&
    STRICT_ROUTE_MATCHING_ISSUE_TITLES.has(
      renderStyledStringToErrorAnsi(issue.title)
    )
  )
}

// The titles of the `PagesFileIssue`s emitted in
// crates/next-core/src/pages_structure.rs. Keep the two in sync: each title has
// a dev test that expects the issue in the terminal while routes are still
// served, which only this list prints (turbopack-native-route-discovery for the
// first two, config-output-export for the third).
const PAGES_FILE_ISSUE_TITLES = new Set([
  'Duplicate page detected',
  'Nested Middleware is not allowed',
  'API Routes cannot be used with "output: export".',
])

/**
 * The Pages Router file checks that Turbopack reports from its scan of the
 * pages directory. They leave routes to serve, like strict route matching.
 */
export function isPagesFileIssue(issue: Issue): boolean {
  return PAGES_FILE_ISSUE_TITLES.has(renderStyledStringToErrorAnsi(issue.title))
}

export function formatWarningsHeader(count: number): string {
  return `Turbopack build encountered ${count} ${count === 1 ? 'warning' : 'warnings'}:`
}

/**
 * Processes and reports build issues from Turbopack's N-API functions.
 *
 * @param result - The result object containing build issues to process.
 * @param isDev - A flag indicating if the build is running in development mode.
 * @param opts.deferWarnings - When true, warnings are returned instead of
 *                             printed so the caller can print them later.
 * @return The formatted warnings when `deferWarnings` is set and nothing threw.
 * @throws {Error} If a fatal issue is encountered, this function throws an error. In development mode, we only throw on
 *                 'fatal' and 'bug' issues. In production mode, we also throw on 'error' issues.
 */
export function printBuildErrors<T>(
  result: TurbopackResult<T>,
  isDev: boolean,
  opts?: {
    deferWarnings?: boolean
    strictRouteMatchingDefaultWarning?: string
  }
): { warnings: string[] } {
  // Issues that we want to stop the server from executing
  const topLevelFatalIssues = []
  // Issues that are true errors, but we believe we can keep running and allow the user to address the issue
  const topLevelErrors = []
  // Issues that are warnings but should not affect the running of the build
  const topLevelWarnings = []

  // Track seen formatted error messages to avoid duplicates
  const seenFatalIssues = new Set<string>()
  const seenErrors = new Set<string>()
  const seenWarnings = new Set<string>()
  let hasStrictRouteMatchingIssue = false

  for (const issue of result.issues) {
    if (isStrictRouteMatchingIssue(issue)) {
      hasStrictRouteMatchingIssue = true
    }

    // We only want to completely shut down the server
    if (issue.severity === 'fatal' || issue.severity === 'bug') {
      const formatted = formatIssue(issue)
      if (!seenFatalIssues.has(formatted)) {
        seenFatalIssues.add(formatted)
        topLevelFatalIssues.push(formatted)
      }
    } else if (isRelevantWarning(issue)) {
      const formatted = formatIssue(issue)
      if (!seenWarnings.has(formatted)) {
        seenWarnings.add(formatted)
        topLevelWarnings.push(formatted)
      }
    } else if (issue.severity === 'error') {
      const formatted = formatIssue(issue)
      if (isDev) {
        // We want to treat errors as recoverable in development
        // so that we can show the errors in the site and allow users
        // to respond to the errors when necessary. In production builds
        // though we want to error out and stop the build process.
        if (!seenErrors.has(formatted)) {
          seenErrors.add(formatted)
          topLevelErrors.push(formatted)
        }
      } else {
        if (!seenFatalIssues.has(formatted)) {
          seenFatalIssues.add(formatted)
          topLevelFatalIssues.push(formatted)
        }
      }
    }
  }
  // TODO: print in order by source location so issues from the same file are displayed together and then add a summary at the end about the number of warnings/errors
  const deferWarnings =
    (opts?.deferWarnings ?? false) && topLevelFatalIssues.length === 0
  if (topLevelWarnings.length > 0 && !deferWarnings) {
    console.warn(
      `${formatWarningsHeader(topLevelWarnings.length)}\n${topLevelWarnings.join('\n')}`
    )
  }

  if (topLevelErrors.length > 0) {
    console.error(
      `Turbopack build encountered ${
        topLevelErrors.length
      } ${topLevelErrors.length === 1 ? 'error' : 'errors'}:\n${topLevelErrors.join('\n')}`
    )
  }

  if (hasStrictRouteMatchingIssue && opts?.strictRouteMatchingDefaultWarning) {
    Log.warnOnce(opts.strictRouteMatchingDefaultWarning)
  }

  if (topLevelFatalIssues.length > 0) {
    throw new Error(
      `Turbopack build failed with ${
        topLevelFatalIssues.length
      } ${topLevelFatalIssues.length === 1 ? 'error' : 'errors'}:\n${topLevelFatalIssues.join('\n')}`
    )
  }

  return { warnings: deferWarnings ? topLevelWarnings : [] }
}
