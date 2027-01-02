import type { Rewrite } from '../lib/load-custom-routes'
import { existsSync } from 'node:fs'
import path from 'node:path'
import {
  ACTION_HEADER,
  NEXT_ROUTER_PREFETCH_HEADER,
  NEXT_ROUTER_SEGMENT_PREFETCH_HEADER,
  NEXT_RSC_UNION_QUERY,
  RSC_HEADER,
} from '../client/components/app-router-headers'
import { COOKIE_NAME_PRERENDER_BYPASS } from '../server/api-utils'
import {
  ACCEPT_MARKDOWN_PATTERN,
  encodeMarkdownPathChars,
  getMarkdownArtifactPath,
  getMarkdownPathname,
} from '../server/lib/accept-markdown'
import { escapeStringRegexp } from '../shared/lib/escape-regexp'
import { encodeURIPath } from '../shared/lib/encode-uri-path'

/**
 * Requests that keep their normal handling instead of being rewritten to a
 * Markdown alternate: client router (RSC, prefetch, segment prefetch, `_rsc`
 * cache-busting), server actions, and Draft Mode.
 */
const MARKDOWN_REWRITE_MISSING: NonNullable<Rewrite['missing']> = [
  { type: 'header', key: RSC_HEADER },
  { type: 'header', key: NEXT_ROUTER_PREFETCH_HEADER },
  { type: 'header', key: NEXT_ROUTER_SEGMENT_PREFETCH_HEADER },
  { type: 'header', key: ACTION_HEADER },
  { type: 'query', key: NEXT_RSC_UNION_QUERY },
  { type: 'cookie', key: COOKIE_NAME_PRERENDER_BYPASS },
]

// Characters path-to-regexp treats specially in a rewrite source, escaped so
// concrete paths match literally. Destinations are parsed as URLs, where `\`
// isn't an escape, so they're percent-encoded instead.
const escapeSource = (pathname: string) =>
  pathname.replace(/[:()*?+{}\\]/g, '\\$&')

// Punctuation `encodeURIComponent` leaves as-is, which clients may still send
// percent-encoded (`(` or `%28`).
const UNESCAPED_PUNCTUATION = "!'()*~"

/**
 * The rewrite `source` (a path-to-regexp pattern, which `next start` matches
 * with) and `regex` (which adapters match with) for a percent-encoded path,
 * matching it literally the way clients may send it: punctuation raw or
 * percent-encoded, and, in `regex`, percent-escapes in either case
 * (`%C3%BC` or `%c3%bc`). path-to-regexp patterns are case-insensitive unless
 * `caseSensitiveRoutes` is set.
 */
function encodedPathMatchers(pathname: string): {
  source: string
  regex: string
} {
  let source = ''
  let regex = ''
  const hex = (byte: string) =>
    byte.replace(/[A-F]/g, (c) => `[${c}${c.toLowerCase()}]`)
  for (const [token, escape] of pathname.matchAll(
    /%([0-9A-F]{2})|[!'()*~]|[^%!'()*~]+|%/g
  )) {
    if (escape) {
      source += token
      regex += `%${hex(escape)}`
    } else if (UNESCAPED_PUNCTUATION.includes(token)) {
      const code = token.charCodeAt(0).toString(16).toUpperCase()
      // An unnamed group: alternatives are regex syntax.
      source += `(${escapeStringRegexp(token)}|%${code})`
      regex += `(?:${escapeStringRegexp(token)}|%${hex(code)})`
    } else {
      source += escapeSource(token)
      regex += escapeStringRegexp(token)
    }
  }
  return { source, regex }
}

/**
 * `experimental.acceptMarkdown`: turns the alternates written while
 * prerendering into the same routing a user would write by hand — one
 * `beforeFiles` rewrite per path, sending `Accept: text/markdown` requests to
 * the path's `.md` URL. Paths whose `.md` URL is already served by a public
 * file or another route, or claimed by another page, are skipped with a
 * warning and keep serving HTML.
 */
export function generateMarkdownRewrites({
  prerenderedPaths,
  encodedPathnames,
  distDir,
  publicDir,
  routePathnames,
  basePath,
  trailingSlash = false,
}: {
  /** Prerendered paths (without basePath). */
  prerenderedPaths: Iterable<string>
  /**
   * The URL-encoded form of prerendered paths generated from params, by
   * pathname. Prerender pathnames keep only path delimiters escaped, so they
   * can't be re-encoded reliably.
   */
  encodedPathnames: ReadonlyMap<string, string>
  distDir: string
  /** The project's `public` directory, when it exists. */
  publicDir: string | undefined
  /** Pathnames of all app and pages routes, e.g. `/notes.md` for `app/notes.md/route.ts`. */
  routePathnames: ReadonlySet<string>
  basePath: string
  /** `trailingSlash` from next.config. */
  trailingSlash?: boolean
}): { rewrites: Rewrite[]; alternates: string[]; warnings: string[] } {
  const byMarkdownPathname = new Map<string, string[]>()
  for (const pathname of prerenderedPaths) {
    const artifact = path.join(distDir, getMarkdownArtifactPath(pathname))
    if (!existsSync(artifact)) continue
    const markdownPathname = getMarkdownPathname(pathname)
    const claimed = byMarkdownPathname.get(markdownPathname)
    if (claimed) claimed.push(pathname)
    else byMarkdownPathname.set(markdownPathname, [pathname])
  }

  const rewrites: Rewrite[] = []
  const alternates: string[] = []
  const warnings: string[] = []
  const skip = (pathname: string, markdownPathname: string, by: string) =>
    warnings.push(
      `\`experimental.acceptMarkdown\`: skipped the Markdown alternate of "${pathname}" because "${markdownPathname}" is already served by ${by}. "${pathname}" serves HTML only.`
    )

  for (const [markdownPathname, pathnames] of [...byMarkdownPathname].sort()) {
    if (pathnames.length > 1) {
      for (const pathname of pathnames) {
        skip(
          pathname,
          markdownPathname,
          `the alternates of ${pathnames.map((p) => `"${p}"`).join(' and ')}`
        )
      }
      continue
    }
    const [pathname] = pathnames
    if (publicDir && existsSync(path.join(publicDir, markdownPathname))) {
      skip(pathname, markdownPathname, `public${markdownPathname}`)
      continue
    }
    if (routePathnames.has(markdownPathname)) {
      skip(pathname, markdownPathname, `the route "${markdownPathname}"`)
      continue
    }

    // Requests arrive percent-encoded, so the rules match the encoded form,
    // e.g. `/a%20b` for `/a b`. Paths without params are literal folder
    // names.
    const encode = (p: string) => encodedPathnames.get(p) ?? encodeURIPath(p)
    const encoded =
      pathname === '/' ? basePath || '/' : `${basePath}${encode(pathname)}`
    const { source, regex } = encodedPathMatchers(encoded)
    rewrites.push({
      // With `trailingSlash`, requests are redirected to the trailing-slash
      // URL, and `source` is matched strictly.
      source: trailingSlash && encoded !== '/' ? `${source}/` : source,
      destination: encodeMarkdownPathChars(
        `${basePath}${getMarkdownPathname(encode(pathname))}`
      ),
      // Concrete paths are matched literally rather than as path-to-regexp
      // patterns, like interception rewrites.
      regex: `^${regex}(?:/)?$`,
      internal: true,
      has: [{ type: 'header', key: 'accept', value: ACCEPT_MARKDOWN_PATTERN }],
      missing: MARKDOWN_REWRITE_MISSING,
    })
    alternates.push(pathname)
  }

  return { rewrites, alternates, warnings }
}
