'use turbopack: no side effects'

import type { DynamicParamTypesShort } from '../shared/lib/app-router-types'
import { DEFAULT_SEGMENT_KEY, PAGE_SEGMENT_KEY } from '../shared/lib/segment'
import { ROOT_SEGMENT_REQUEST_KEY } from '../shared/lib/segment-cache/segment-value-encoding'
import {
  NEXT_REWRITTEN_PATH_HEADER,
  NEXT_REWRITTEN_QUERY_HEADER,
  NEXT_RSC_UNION_QUERY,
} from './components/app-router-headers'
import { hasBasePath } from './has-base-path'
import { normalizePathTrailingSlash } from './normalize-trailing-slash'
import { removeBasePath } from './remove-base-path'
import type {
  NormalizedPathname,
  NormalizedSearch,
} from './components/segment-cache/cache-key'
import type { RSCResponse } from './components/router-reducer/fetch-server-response'
import {
  getRenderedSearch as getRenderedSearchFromQuery,
  searchParamsToUrlQuery,
} from '../shared/lib/router/utils/querystring'

export { searchParamsToUrlQuery as urlSearchParamsToParsedUrlQuery }

export type RouteParamValue = string | Array<string> | null

export function normalizeRenderedSearch(search: string): NormalizedSearch {
  // The same search params should produce the same string whether they came
  // from the URL, a rewrite header, or the response (e.g. '+' vs '%20'). Only
  // used for the rendered search. Request URLs keep their original form,
  // since middleware and rewrites may depend on it.
  return getRenderedSearchFromQuery(
    searchParamsToUrlQuery(new URLSearchParams(search))
  ) as NormalizedSearch
}

export function getRenderedSearch(
  response: RSCResponse | Response
): NormalizedSearch {
  // If the server performed a rewrite, the search params used to render the
  // page will be different from the params in the request URL. In this case,
  // the response will include a header that gives the rewritten search query.
  // If the header is not present, there was no rewrite, so we use the search
  // query of the response URL.
  const rewrittenQuery = response.headers.get(NEXT_REWRITTEN_QUERY_HEADER)
  return normalizeRenderedSearch(
    rewrittenQuery ?? urlToUrlWithoutFlightMarker(new URL(response.url)).search
  )
}

function stripBasePath(pathname: string): NormalizedPathname {
  return (
    process.env.__NEXT_ROUTER_BASEPATH
      ? hasBasePath(pathname)
        ? removeBasePath(pathname)
        : pathname
      : pathname
  ) as NormalizedPathname
}

export function getRenderedPathname(
  response: RSCResponse | Response
): NormalizedPathname {
  // If the server performed a rewrite, the pathname used to render the
  // page will be different from the pathname in the request URL. In this case,
  // the response will include a header that gives the rewritten pathname.
  return (
    (response.headers.get(
      NEXT_REWRITTEN_PATH_HEADER
    ) as NormalizedPathname | null) ??
    stripBasePath(urlToUrlWithoutFlightMarker(new URL(response.url)).pathname)
  )
}

/**
 * Like getRenderedPathname, but derived from the request URL rather than the
 * response. Used in output: "export" mode, where the response URL has the
 * segment filename appended to the pathname — and where rewrites don't
 * exist, so the request pathname is always the rendered pathname.
 */
export function getPathnameFromRequestURL(url: URL): NormalizedPathname {
  return stripBasePath(url.pathname)
}

// Pathname parts come from `URL.pathname.split('/')`, so they are already
// in the encoded form the URL parser produces. The server-side equivalent
// (`get-dynamic-param.ts`) starts from a decoded param value and applies
// `encodeURIComponent` once. The two encodings are not the same — for
// example, the URL parser leaves `,` and `:` untouched while
// `encodeURIComponent` percent-encodes them. To produce the same canonical
// form on the client (and avoid double-encoding `%xx` sequences such as
// `%2F` → `%252F`), we decode the URL part first and re-encode it.
export function canonicalizeURLPart(part: string): string {
  try {
    return encodeURIComponent(decodeURIComponent(part))
  } catch {
    // `decodeURIComponent` throws on malformed sequences. Fall back to the
    // already-encoded form rather than failing the navigation.
    return part
  }
}

export function parseDynamicParamFromURLPart(
  paramType: DynamicParamTypesShort,
  pathnameParts: Array<string>,
  partIndex: number
): RouteParamValue {
  // This needs to match the behavior in get-dynamic-param.ts:
  // - 'c' / 'ci*': catchall — remaining parts as array (or [] if none); intercepted
  //   variants strip the interception marker prefix (`paramType.length - 2`) from part 0.
  // - 'oc': optional catchall — remaining parts as array, or null if none.
  // - 'd' / 'di*': dynamic — single part (or '' if missing, e.g. mismatched
  //   x-nextjs-rewritten-path); intercepted variants strip `paramType.length - 2`.
  const isCatchall = paramType[0] === 'c' || paramType === 'oc'
  if (partIndex >= pathnameParts.length) {
    // For dynamic params ('d' / 'di*'), the route tree expected more parts than
    // the URL had (e.g. bad x-nextjs-rewritten-path header). TODO: Consider
    // aborting during prefetch or triggering a hard refresh on client nav.
    return paramType === 'oc' ? null : isCatchall ? [] : ''
  }
  const prefix = paramType.length > 2 ? paramType.length - 2 : 0
  if (isCatchall) {
    return pathnameParts
      .slice(partIndex)
      .map((s, i) =>
        canonicalizeURLPart(i === 0 && prefix ? s.slice(prefix) : s)
      )
  }
  const part = pathnameParts[partIndex]
  return canonicalizeURLPart(prefix ? part.slice(prefix) : part)
}

export function doesStaticSegmentAppearInURL(segment: string): boolean {
  // This is not a parameterized segment; however, we need to determine
  // whether or not this segment appears in the URL. For example, route
  // groups do not appear in the URL, so they should be skipped. Any other
  // special cases must be handled here.
  // TODO: Consider encoding this directly into the router tree instead of
  // inferring it on the client based on the segment type. Something like
  // a `doesAppearInURL` flag in FlightRouterState.
  return !(
    segment === ROOT_SEGMENT_REQUEST_KEY ||
    // For some reason, the loader tree sometimes includes extra __PAGE__
    // "layouts" when part of a parallel route. But it's not a leaf node.
    // Otherwise, we wouldn't need this special case because pages are
    // always leaf nodes.
    // TODO: Investigate why the loader produces these fake page segments.
    segment === PAGE_SEGMENT_KEY ||
    // Route groups.
    (segment[0] === '(' && segment.endsWith(')')) ||
    segment === DEFAULT_SEGMENT_KEY ||
    segment === '/_not-found'
  )
}

export function getCacheKeyForDynamicParam(
  paramValue: RouteParamValue
): string {
  // This needs to match the logic in get-dynamic-param.ts, until we're able to
  // unify the various implementations so that these are always computed on
  // the client.
  return typeof paramValue === 'string'
    ? paramValue
    : paramValue === null
      ? ''
      : paramValue.join('/')
}

export function urlToUrlWithoutFlightMarker(url: URL): URL {
  const clean = new URL(url)
  clean.searchParams.delete(NEXT_RSC_UNION_QUERY)
  if (
    process.env.NODE_ENV === 'production' &&
    process.env.__NEXT_CONFIG_OUTPUT === 'export' &&
    clean.pathname.endsWith('.txt')
  ) {
    const { pathname } = clean
    // Undo the marker appended in `fetchServerResponse`, which is keyed on
    // whether the requested pathname ended with a slash: `index.txt` for
    // `/foo/`, `.txt` for `/foo`. Slicing off only `index.txt` keeps that
    // slash, then `normalizePathTrailingSlash` applies the configured
    // policy so we don't hand-roll a second one here.
    const length = pathname.endsWith('/index.txt') ? 9 : 4
    clean.pathname = normalizePathTrailingSlash(pathname.slice(0, -length))
  }
  return clean
}

export function getParamValueFromCacheKey(
  paramCacheKey: string,
  paramType: DynamicParamTypesShort
) {
  // Turn the cache key string sent by the server (as part of FlightRouterState)
  // into a value that can be passed to `useParams` and client components.
  // Catch-all param keys are a concatenation of the path segments (see
  // `getSelectedParams`).
  // TODO: We should just pass the array directly, rather than concatenate
  // it to a string and then split it back to an array.
  return paramType === 'c' || paramType === 'oc'
    ? paramCacheKey.split('/')
    : paramCacheKey
}
