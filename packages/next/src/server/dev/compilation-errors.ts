/**
 * Routes that are compiled once and rendered for every request in the same
 * router. An error in one of them breaks every page, so their errors have to be
 * reported for every page.
 */
const SHARED_ROUTES = new Set([
  '/_app',
  '/_document',
  '/_error',
  '/middleware',
  '/instrumentation',
])

/**
 * File names that are not part of the route of the segment they live in, e.g.
 * `app/blog/page.tsx` is the page of `/blog`.
 */
const PAGE_FILE_SEGMENTS = new Set([
  'default',
  'error',
  'forbidden',
  'global-error',
  'layout',
  'loading',
  'not-found',
  'page',
  'route',
  'template',
  'unauthorized',
])

/**
 * The dev server asks for the entry of a page, which carries the page file
 * segment: the entry of `/blog` is `/blog/page`.
 */
function matchesPage(page: string, route: string): boolean {
  return page === route || page === `${route === '/' ? '' : route}/page`
}

export function isSharedRoute(route: string): boolean {
  return SHARED_ROUTES.has(route)
}

/**
 * In development every page is compiled on demand, so an error that belongs to
 * one page's module graph must not fail requests for the other pages.
 *
 * Errors that could not be attributed to a route are kept for every page,
 * because they concern the whole compilation.
 */
export function selectCompilationErrorsForPage<ErrorType>(options: {
  page: string
  errorsByRoute: ReadonlyMap<string, readonly ErrorType[]>
  unattributedErrors: readonly ErrorType[]
}): ErrorType[] {
  const { page, errorsByRoute, unattributedErrors } = options
  const errors: ErrorType[] = [...unattributedErrors]

  for (const [route, routeErrors] of errorsByRoute) {
    if (matchesPage(page, route) || isSharedRoute(route)) {
      errors.push(...routeErrors)
    }
  }

  return errors
}

function getAppRoute(segments: string[]): string {
  const routeSegments = segments
    // Route groups and parallel route slots are not part of the URL.
    .filter((segment) => !/^\(.*\)$/.test(segment) && !segment.startsWith('@'))
    // Interception markers, e.g. `(.)photo`, are not part of the URL either.
    .map((segment) => segment.replace(/^\(\.+\)/, ''))

  const lastSegment = routeSegments[routeSegments.length - 1]

  if (lastSegment !== undefined && PAGE_FILE_SEGMENTS.has(lastSegment)) {
    routeSegments.pop()
  }

  return routeSegments.length === 0 ? '/' : `/${routeSegments.join('/')}`
}

/**
 * Derives the route of the page file an error points at. The `file` of a
 * webpack error is formatted as `<path>:<line>:<column>` and is relative to the
 * project directory, e.g. `app/blog/page.tsx:1:1`.
 *
 * Errors that point at a file which is not a page (a shared component, a config
 * file, ...) are not attributed to a route.
 */
export function getRouteFromErrorFile(file: string | undefined): string | null {
  if (!file) {
    return null
  }

  const filePath = file.split(':')[0].replace(/^\.\//, '').replace(/\\/g, '/')
  const filePathWithoutExtension = filePath.replace(/\.[^./]+$/, '')

  const appMatch = /(?:^|\/)app\/(.+)$/.exec(filePathWithoutExtension)
  if (appMatch) {
    return getAppRoute(appMatch[1].split('/'))
  }

  const pagesMatch = /(?:^|\/)pages\/(.+)$/.exec(filePathWithoutExtension)
  if (pagesMatch) {
    return `/${pagesMatch[1].replace(/(?:^|\/)index$/, '')}`
  }

  return null
}
