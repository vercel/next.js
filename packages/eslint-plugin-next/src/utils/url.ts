import * as path from 'path'
import * as fs from 'fs'
import {
  DEFAULT_PAGE_EXTENSIONS,
  normalizePageExtensions,
} from './get-page-extensions'

// Cache for fs.readdirSync lookup.
// Prevent multiple blocking IO requests that have already been calculated.
const fsReadDirSyncCache = {}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function createPageExtensionMatchers(
  pageExtensions: string[] = DEFAULT_PAGE_EXTENSIONS
) {
  const normalized =
    normalizePageExtensions(pageExtensions) ?? DEFAULT_PAGE_EXTENSIONS
  // Match longer extensions first so compound extensions like 'page.tsx'
  // match before shorter ones like 'tsx'.
  const sorted = [...normalized].sort((a, b) => b.length - a.length)
  const extGroup = sorted.map(escapeRegExp).join('|')

  return {
    fileRegex: new RegExp(`\\.(?:${extGroup})$`),
    indexRegex: new RegExp(`^index\\.(?:${extGroup})$`),
    appLeafRegex: new RegExp(`^(?:page|route)\\.(?:${extGroup})$`),
  }
}

/**
 * Recursively parse directory for page URLs.
 */
function parseUrlForPages(
  urlprefix: string,
  directory: string,
  matchers: ReturnType<typeof createPageExtensionMatchers>
) {
  fsReadDirSyncCache[directory] ??= fs.readdirSync(directory, {
    withFileTypes: true,
  })
  const { fileRegex, indexRegex } = matchers
  const res = []
  fsReadDirSyncCache[directory].forEach((dirent) => {
    if (!dirent.isDirectory() && fileRegex.test(dirent.name)) {
      if (indexRegex.test(dirent.name)) {
        res.push(`${urlprefix}${dirent.name.replace(indexRegex, '')}`)
      }
      res.push(`${urlprefix}${dirent.name.replace(fileRegex, '')}`)
    } else {
      const dirPath = path.join(directory, dirent.name)
      if (dirent.isDirectory() && !dirent.isSymbolicLink()) {
        res.push(
          ...parseUrlForPages(urlprefix + dirent.name + '/', dirPath, matchers)
        )
      }
    }
  })
  return res
}

/**
 * Recursively parse app directory for URLs.
 */
function parseUrlForAppDir(
  urlprefix: string,
  directory: string,
  matchers: ReturnType<typeof createPageExtensionMatchers>
) {
  fsReadDirSyncCache[directory] ??= fs.readdirSync(directory, {
    withFileTypes: true,
  })
  const { appLeafRegex, fileRegex } = matchers
  const res = []
  fsReadDirSyncCache[directory].forEach((dirent) => {
    if (dirent.isDirectory() && !dirent.name.startsWith('_')) {
      res.push(
        ...parseUrlForAppDir(
          `${urlprefix}${dirent.name}/`,
          path.join(directory, dirent.name),
          matchers
        )
      )
    } else if (!dirent.isDirectory() && appLeafRegex.test(dirent.name)) {
      res.push(`${urlprefix}${dirent.name.replace(fileRegex, '')}`)
    }
  })
  return res
}

/**
 * Takes a URL and does the following things.
 *  - Replaces `index.html` with `/`
 *  - Makes sure all URLs are have a trailing `/`
 *  - Removes query string
 */
export function normalizeURL(url: string) {
  if (!url) {
    return
  }
  url = url.split('?', 1)[0]
  url = url.split('#', 1)[0]
  url = url = url.replace(/(\/index\.html)$/, '/')
  // Empty URLs should not be trailed with `/`, e.g. `#heading`
  if (url === '') {
    return url
  }
  url = url.endsWith('/') ? url : url + '/'
  return url
}

/**
 * Normalizes an app route so it represents the actual request path. Essentially
 * performing the following transformations:
 *
 * - `/(dashboard)/user/[id]/page` to `/user/[id]`
 * - `/(dashboard)/account/page` to `/account`
 * - `/user/[id]/page` to `/user/[id]`
 * - `/account/page` to `/account`
 * - `/page` to `/`
 * - `/(dashboard)/user/[id]/route` to `/user/[id]`
 * - `/(dashboard)/account/route` to `/account`
 * - `/user/[id]/route` to `/user/[id]`
 * - `/account/route` to `/account`
 * - `/route` to `/`
 * - `/` to `/`
 *
 * @param route the app route to normalize
 * @returns the normalized pathname
 */
export function normalizeAppPath(route: string) {
  return ensureLeadingSlash(
    route.split('/').reduce((pathname, segment, index, segments) => {
      // Empty segments are ignored.
      if (!segment) {
        return pathname
      }

      // Groups are ignored.
      if (isGroupSegment(segment)) {
        return pathname
      }

      // Parallel segments are ignored.
      if (segment[0] === '@') {
        return pathname
      }

      // The last segment (if it's a leaf) should be ignored.
      if (
        (segment === 'page' || segment === 'route') &&
        index === segments.length - 1
      ) {
        return pathname
      }

      return `${pathname}/${segment}`
    }, '')
  )
}

/**
 * Gets the possible URLs from a directory.
 */
export function getUrlFromPagesDirectories(
  urlPrefix: string,
  directories: string[],
  pageExtensions: string[] = DEFAULT_PAGE_EXTENSIONS
) {
  const matchers = createPageExtensionMatchers(pageExtensions)
  return Array.from(
    // De-duplicate similar pages across multiple directories.
    new Set(
      directories
        .flatMap((directory) =>
          parseUrlForPages(urlPrefix, directory, matchers)
        )
        .map((url) => normalizeURL(url))
    )
  ).map(createRouteRegex)
}

export function getUrlFromAppDirectory(
  urlPrefix: string,
  directories: string[],
  pageExtensions: string[] = DEFAULT_PAGE_EXTENSIONS
) {
  const matchers = createPageExtensionMatchers(pageExtensions)
  return Array.from(
    // De-duplicate similar pages across multiple directories.
    new Set(
      directories
        .map((directory) => parseUrlForAppDir(urlPrefix, directory, matchers))
        .flat()
        .map((url) => normalizeURL(normalizeAppPath(url)))
    )
  ).map(createRouteRegex)
}

function createRouteRegex(url: string) {
  const segments = url.slice(1, -1).split('/')
  const pattern = segments
    .map((segment) => {
      if (/^\[\[\.\.\.[^[\]]+\]\]$/.test(segment)) {
        return '(?:[^/.]+/)*'
      }
      if (/^\[\.\.\.[^[\]]+\]$/.test(segment)) {
        return '(?:[^/.]+/)+'
      }
      if (/^\[[^[\]]+\]$/.test(segment)) {
        return '[^/.]+/'
      }
      return segment ? `${escapeRegExp(segment)}/` : ''
    })
    .join('')
  return new RegExp(`^/${pattern}$`)
}

export function execOnce<TArgs extends any[], TResult>(
  fn: (...args: TArgs) => TResult
): (...args: TArgs) => TResult {
  let used = false
  let result: TResult

  return (...args: TArgs) => {
    if (!used) {
      used = true
      result = fn(...args)
    }
    return result
  }
}

function ensureLeadingSlash(route: string) {
  return route.startsWith('/') ? route : `/${route}`
}

function isGroupSegment(segment: string) {
  return segment[0] === '(' && segment.endsWith(')')
}
