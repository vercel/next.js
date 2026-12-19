import type { LoaderTree } from './app-dir-module'
import { getLayoutOrPageModule } from './app-dir-module'
import { isClientReference } from '../../lib/client-and-server-references'
import { MARKDOWN_CONTENT_TYPE_HEADER } from '../../lib/constants'
import { normalizePagePath } from '../../shared/lib/page-path/normalize-page-path'
import { getSegmentParam } from '../../shared/lib/router/utils/get-segment-param'
import { getRouteMatcher } from '../../shared/lib/router/utils/route-matcher'
import { getRouteRegex } from '../../shared/lib/router/utils/route-regex'

/**
 * Helpers for `experimental.acceptMarkdown`: App Router pages may export a
 * `markdown` string or function. Its value is prerendered as an alternate
 * served at the page's `.md` URL, and a generated `beforeFiles` rewrite sends
 * `Accept: text/markdown` requests there (dev negotiates at runtime instead).
 */

export const MARKDOWN_CONTENT_TYPE = MARKDOWN_CONTENT_TYPE_HEADER

/** Suffix of a page's public alternate URL and of its prerendered artifact. */
export const MARKDOWN_SUFFIX = '.md'

/**
 * Directory of prerendered alternates, relative to `distDir`. Kept outside
 * `server/app`, where a user route such as `app/notes.md/route.ts` owns the
 * `notes.md` directory.
 */
export const MARKDOWN_ARTIFACT_DIRECTORY = 'server/markdown'

/** Path of a page's prerendered alternate, relative to `distDir`. */
export function getMarkdownArtifactPath(pathname: string): string {
  return `${MARKDOWN_ARTIFACT_DIRECTORY}/${getMarkdownArtifactName(pathname)}${MARKDOWN_SUFFIX}`
}

// Keeps file names well under common 255-byte limits.
const MAX_ARTIFACT_NAME_LENGTH = 200

/**
 * A flat, collision-free file name for a page's alternate. Mirroring the path
 * as directories can't work: `/foo` would need `foo.md` as a file while
 * `/foo.md/bar` needs it as a directory. Each path is percent-encoded into a
 * single name instead, including characters that `encodeURIComponent` keeps
 * but some file systems reject (`*`). Long names keep a readable prefix and
 * a hash of the full path.
 */
function getMarkdownArtifactName(pathname: string): string {
  const normalized = normalizePagePath(pathname)
  const name = encodeURIComponent(normalized).replace(
    /[!'()*~]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  )
  if (name.length <= MAX_ARTIFACT_NAME_LENGTH) return name
  return `${name.slice(0, MAX_ARTIFACT_NAME_LENGTH - 20)}~${hashPathname(normalized)}`
}

// 64-bit FNV-1a, as hex. Not cryptographic; only needs to tell apart long
// paths that share a prefix. Kept dependency-free because this module is
// bundled into the page runtime.
function hashPathname(value: string): string {
  let hash = BigInt('0xcbf29ce484222325')
  const prime = BigInt('0x100000001b3')
  const mask = BigInt('0xffffffffffffffff')
  for (const byte of new TextEncoder().encode(value)) {
    hash = ((hash ^ BigInt(byte)) * prime) & mask
  }
  return hash.toString(16).padStart(16, '0')
}

/**
 * The public `.md` URL of a page's alternate (without basePath): `/` maps to
 * `/index.md`, any other path to `<path>.md`.
 */
export function getMarkdownPathname(pathname: string): string {
  return `${pathname === '/' ? '/index' : pathname}${MARKDOWN_SUFFIX}`
}

/**
 * Characters path-to-regexp treats specially that `encodeURIComponent` leaves
 * as-is. Generated rewrite destinations percent-encode them, since
 * destinations are parsed as URLs (where `\` isn't an escape); the router
 * decodes them along with every other escape.
 */
const PATTERN_CHARS = /[:()*+{}\\]/g

/** Percent-encodes path-to-regexp metacharacters in a literal pathname. */
export function encodeMarkdownPathChars(pathname: string): string {
  return pathname.replace(
    PATTERN_CHARS,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  )
}

/**
 * Page paths a `.md` URL (without basePath) could belong to: `/index.md` is
 * both the root's alternate and a literal `/index` page's. Empty when the URL
 * isn't an alternate URL.
 */
export function getPathnameCandidatesFromMarkdownPathname(
  markdownPathname: string
): string[] {
  if (!markdownPathname.endsWith(MARKDOWN_SUFFIX)) return []
  const pathname = markdownPathname.slice(0, -MARKDOWN_SUFFIX.length)
  // `/.md` and `/foo/.md` aren't alternates.
  if (pathname === '' || pathname.endsWith('/')) return []
  return pathname === '/index' ? ['/', '/index'] : [pathname]
}

export type MarkdownExport =
  | string
  | ((props: {
      params: Promise<Record<string, string | string[] | undefined>>
      searchParams: Promise<Record<string, string | string[] | undefined>>
    }) => string | Promise<string>)

export class AcceptMarkdownError extends Error {
  constructor(page: string, message: string) {
    super(`\`experimental.acceptMarkdown\`: page "${page}" ${message}`)
    this.name = 'AcceptMarkdownError'
  }
}

/** Loads the leaf page module of a loader tree (following `children`). */
export async function getPageModule(
  loaderTree: LoaderTree
): Promise<any | undefined> {
  let node: LoaderTree | undefined = loaderTree
  while (node) {
    const { page: pageModule } = node[2]
    if (pageModule) return pageModule[0]()
    node = node[1].children
  }
  return undefined
}

/**
 * Returns the `markdown` export of the leaf page module of a loader tree, or
 * `undefined` when the page doesn't define one.
 */
export async function getPageMarkdownExport(
  loaderTree: LoaderTree,
  page: string
): Promise<MarkdownExport | undefined> {
  const mod = await getPageModule(loaderTree)
  if (!mod) return undefined
  if (isClientReference(mod)) {
    if ('markdown' in mod) {
      throw new AcceptMarkdownError(
        page,
        `can't export \`markdown\` from a "use client" page.`
      )
    }
    return undefined
  }
  const exp = mod.markdown
  if (exp === undefined) return undefined
  if (typeof exp === 'string' || typeof exp === 'function') return exp
  throw new AcceptMarkdownError(
    page,
    `exports \`markdown\` as ${typeof exp}; expected a string or a function returning a string.`
  )
}

type Params = Record<string, string | string[] | undefined>

function paramKey(value: unknown): string {
  return JSON.stringify(
    Array.isArray(value)
      ? value.map(String)
      : value === undefined
        ? null
        : String(value)
  )
}

/**
 * Dev only: whether `params` were generated by `generateStaticParams` along
 * the page's loader-tree chain (layouts and page), so dev only serves
 * alternates for paths a production build would prerender. Every dynamic
 * segment of the route must be produced by some `generateStaticParams`.
 */
export async function isGeneratedParams(
  loaderTree: LoaderTree,
  params: Params
): Promise<boolean> {
  const paramNames: string[] = []
  let combinations: Params[] = [{}]
  let node: LoaderTree | undefined = loaderTree
  while (node) {
    const segmentParam = getSegmentParam(node[0])
    if (segmentParam) paramNames.push(segmentParam.paramName)

    const { mod } = await getLayoutOrPageModule(node)
    if (
      mod &&
      !isClientReference(mod) &&
      typeof mod.generateStaticParams === 'function'
    ) {
      const next: Params[] = []
      for (const parent of combinations) {
        const generated: Params[] =
          (await mod.generateStaticParams({ params: parent })) ?? []
        for (const child of generated) next.push({ ...parent, ...child })
      }
      combinations = next
    }
    // A page segment's module is the page itself; stop after it.
    if (node[2].page) break
    node = node[1].children
  }

  return combinations.some((candidate) =>
    paramNames.every(
      (name) =>
        name in candidate &&
        paramKey(candidate[name]) === paramKey(params[name])
    )
  )
}

/**
 * Dev only: the params of `page` (e.g. `/posts/[slug]`) for a request
 * `pathname`, or `undefined` when the page's route doesn't match it.
 */
export function matchPageParams(
  page: string,
  pathname: string
): Params | undefined {
  try {
    const params = getRouteMatcher(getRouteRegex(page))(pathname)
    return params === false ? undefined : params
  } catch {
    return undefined
  }
}

/**
 * Resolves a `markdown` export to its content. `searchParams` isn't available
 * because alternates are static: reading it throws.
 */
export async function resolveMarkdown(
  exp: MarkdownExport,
  page: string,
  params: Record<string, string | string[] | undefined>
): Promise<string> {
  if (typeof exp === 'string') return exp

  const searchParams = {
    then() {
      throw new AcceptMarkdownError(
        page,
        `reads \`searchParams\` in \`markdown()\`; alternates are static and can't use request data.`
      )
    },
  } as unknown as Promise<Record<string, string | string[] | undefined>>

  let result: unknown
  try {
    result = await exp({ params: Promise.resolve(params), searchParams })
  } catch (err) {
    if (err instanceof AcceptMarkdownError) throw err
    throw new AcceptMarkdownError(
      page,
      `failed to generate its markdown alternate. \`markdown()\` must be static: it can't use request APIs like \`headers()\`, \`cookies()\`, \`connection()\` or \`draftMode()\`.\n${err instanceof Error ? err.message : String(err)}`
    )
  }
  if (typeof result !== 'string') {
    throw new AcceptMarkdownError(
      page,
      `\`markdown()\` returned ${result === null ? 'null' : typeof result}; expected a string.`
    )
  }
  return result
}

/**
 * Builds a case-insensitive pattern from a lowercase literal using character
 * classes, since `has` values are plain regex strings without flags.
 */
function caseInsensitive(literal: string): string {
  return literal.replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`)
}

// A media-range parameter other than `q`.
const OTHER_PARAM = '\\s*;(?!\\s*[qQ]\\s*=)[^,;]*'
// A q-value greater than 0: `1`, `1.0`..`1.000`, or a fractional value
// with at least one non-zero digit, e.g. `0.1`, `0.10` or `.500`.
const POSITIVE_Q = '(?:1(?:\\.0{0,3})?|0?\\.(?=\\d{1,3}(?:\\D|$))\\d*[1-9]\\d*)'

/**
 * Regex source matching an `Accept` header that lists `text/markdown`
 * explicitly with q > 0 (no q counts as 1). The media type and `q` are
 * case-insensitive, other parameters and whitespace are allowed, and
 * wildcards or other types such as `text/x-markdown` don't count. Relative
 * ranking against `text/html` isn't considered.
 *
 * Used verbatim as the `has` value of generated `beforeFiles` rewrites, and by
 * the dev server's runtime negotiation, so both agree.
 */
export const ACCEPT_MARKDOWN_PATTERN =
  `(?:.*,)?\\s*${caseInsensitive('text/markdown')}` +
  `(?:${OTHER_PARAM})*` +
  `(?:\\s*;\\s*[qQ]\\s*=\\s*${POSITIVE_Q}(?:${OTHER_PARAM})*)?` +
  `\\s*(?:,.*)?`

const ACCEPT_MARKDOWN_REGEX = new RegExp(`^(?:${ACCEPT_MARKDOWN_PATTERN})$`)

/** Whether an `Accept` header asks for Markdown (see `ACCEPT_MARKDOWN_PATTERN`). */
export function prefersMarkdown(
  accept: string | string[] | undefined
): boolean {
  if (!accept) return false
  const header = Array.isArray(accept) ? accept.join(',') : accept
  return ACCEPT_MARKDOWN_REGEX.test(header)
}

/**
 * Reads the alternate prerendered for `pathname` at build time, or `undefined`
 * when none was written (Node.js runtime only).
 */
export async function readPrerenderedMarkdown(
  relativeProjectDir: string,
  distDir: string,
  pathname: string
): Promise<string | undefined> {
  // `if/else` rather than an early return, so Edge bundles drop the Node.js
  // `require()`s.
  if (process.env.NEXT_RUNTIME === 'edge') {
    return undefined
  } else {
    const { join } = require('path') as typeof import('path')
    const { readFile } = require('fs/promises') as typeof import('fs/promises')
    const file = join(
      /* turbopackIgnore: true */
      process.cwd(),
      relativeProjectDir,
      distDir,
      getMarkdownArtifactPath(pathname)
    )
    try {
      return await readFile(/* turbopackIgnore: true */ file, 'utf8')
    } catch (err: any) {
      if (err?.code === 'ENOENT') return undefined
      throw err
    }
  }
}
