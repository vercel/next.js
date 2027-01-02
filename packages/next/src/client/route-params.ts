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
import type { ParsedUrlQuery } from 'querystring'
import { getRenderedSearch as getRenderedSearchFromQuery } from '../shared/lib/router/utils/querystring'

export type RouteParamValue = string | Array<string> | null

export function normalizeRenderedSearch(search: string): NormalizedSearch {
  // The same search params should produce the same string whether they came
  // from the URL, a rewrite header, or the response (e.g. '+' vs '%20'). Only
  // used for the rendered search. Request URLs keep their original form,
  // since middleware and rewrites may depend on it.
  const query = urlSearchParamsToParsedUrlQuery(new URLSearchParams(search))
  return getRenderedSearchFromQuery(query) as NormalizedSearch
}

/**
 * The router uses the rendered search as a cache key, and predicts it from the
 * URL. A rewrite may return the same params in a different key order. If that's
 * the only difference, this returns the rendered search in the order of the
 * URL, so that it matches the prediction. Everything else, including the order
 * of the values of a repeated key, still counts as a different search.
 *
 * The page keeps the order it was rendered with. URLs that differ only in the
 * order in which the server gave the same params share an entry.
 */
export function matchKeyOrderOfURL(
  renderedSearch: string,
  urlSearch: string
): NormalizedSearch {
  const requestedSearch = normalizeRenderedSearch(urlSearch)
  return sortSearchByKey(renderedSearch) === sortSearchByKey(requestedSearch)
    ? requestedSearch
    : (renderedSearch as NormalizedSearch)
}

function sortSearchByKey(search: string): string {
  // The sort is stable, so the values of a repeated key keep their order.
  return search
    .slice(1)
    .split('&')
    .sort((a, b) => {
      const keyA = a.split('=', 1)[0]
      const keyB = b.split('=', 1)[0]
      return keyA < keyB ? -1 : keyA > keyB ? 1 : 0
    })
    .join('&')
}

export function getRenderedSearch(
  response: RSCResponse | Response
): NormalizedSearch {
  const urlSearch = urlToUrlWithoutFlightMarker(new URL(response.url)).search

  // If the server performed a rewrite, the search params used to render the
  // page will be different from the params in the request URL. In this case,
  // the response will include a header that gives the rewritten search query.
  const rewrittenQuery = response.headers.get(NEXT_REWRITTEN_QUERY_HEADER)
  if (rewrittenQuery !== null) {
    return matchKeyOrderOfURL(
      normalizeRenderedSearch(rewrittenQuery),
      urlSearch
    )
  }
  // If the header is not present, there was no rewrite, so we use the search
  // query of the response URL.
  return normalizeRenderedSearch(urlSearch)
}

export function getRenderedPathname(
  response: RSCResponse | Response
): NormalizedPathname {
  // If the server performed a rewrite, the pathname used to render the
  // page will be different from the pathname in the request URL. In this case,
  // the response will include a header that gives the rewritten pathname.
  const rewrittenPath = response.headers.get(NEXT_REWRITTEN_PATH_HEADER)
  if (rewrittenPath !== null) {
    return rewrittenPath as NormalizedPathname
  }

  const pathname = urlToUrlWithoutFlightMarker(new URL(response.url)).pathname
  return (
    hasBasePath(pathname) ? removeBasePath(pathname) : pathname
  ) as NormalizedPathname
}

/**
 * Like getRenderedPathname, but derived from the request URL rather than the
 * response. Used in output: "export" mode, where the response URL has the
 * segment filename appended to the pathname — and where rewrites don't
 * exist, so the request pathname is always the rendered pathname.
 */
export function getPathnameFromRequestURL(url: URL): NormalizedPathname {
  const pathname = url.pathname
  return (
    hasBasePath(pathname) ? removeBasePath(pathname) : pathname
  ) as NormalizedPathname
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
  // This needs to match the behavior in get-dynamic-param.ts.
  switch (paramType) {
    // Catchalls
    case 'c': {
      // Catchalls receive all the remaining URL parts. If there are no
      // remaining pathname parts, return an empty array.
      return partIndex < pathnameParts.length
        ? pathnameParts.slice(partIndex).map((s) => canonicalizeURLPart(s))
        : []
    }
    // Catchall intercepted
    case 'ci(..)(..)':
    case 'ci(.)':
    case 'ci(..)':
    case 'ci(...)': {
      const prefix = paramType.length - 2
      return partIndex < pathnameParts.length
        ? pathnameParts.slice(partIndex).map((s, i) => {
            if (i === 0) {
              return canonicalizeURLPart(s.slice(prefix))
            }

            return canonicalizeURLPart(s)
          })
        : []
    }
    // Optional catchalls
    case 'oc': {
      // Optional catchalls receive all the remaining URL parts, unless this is
      // the end of the pathname, in which case they return null.
      return partIndex < pathnameParts.length
        ? pathnameParts.slice(partIndex).map((s) => canonicalizeURLPart(s))
        : null
    }
    // Dynamic
    case 'd': {
      if (partIndex >= pathnameParts.length) {
        // The route tree expected there to be more parts in the URL than there
        // actually are. This could happen if the x-nextjs-rewritten-path header
        // is incorrectly set, or potentially due to bug in Next.js. TODO:
        // Should this be a hard error? During a prefetch, we can just abort.
        // During a client navigation, we could trigger a hard refresh. But if
        // it happens during initial render, we don't really have any
        // recovery options.
        return ''
      }
      return canonicalizeURLPart(pathnameParts[partIndex])
    }
    // Dynamic intercepted
    case 'di(..)(..)':
    case 'di(.)':
    case 'di(..)':
    case 'di(...)': {
      const prefix = paramType.length - 2
      if (partIndex >= pathnameParts.length) {
        // The route tree expected there to be more parts in the URL than there
        // actually are. This could happen if the x-nextjs-rewritten-path header
        // is incorrectly set, or potentially due to bug in Next.js. TODO:
        // Should this be a hard error? During a prefetch, we can just abort.
        // During a client navigation, we could trigger a hard refresh. But if
        // it happens during initial render, we don't really have any
        // recovery options.
        return ''
      }

      return canonicalizeURLPart(pathnameParts[partIndex].slice(prefix))
    }
    default:
      paramType satisfies never
      return ''
  }
}

export function doesStaticSegmentAppearInURL(segment: string): boolean {
  // This is not a parameterized segment; however, we need to determine
  // whether or not this segment appears in the URL. For example, this route
  // groups do not appear in the URL, so they should be skipped. Any other
  // special cases must be handled here.
  // TODO: Consider encoding this directly into the router tree instead of
  // inferring it on the client based on the segment type. Something like
  // a `doesAppearInURL` flag in FlightRouterState.
  if (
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
  ) {
    return false
  } else {
    // All other segment types appear in the URL
    return true
  }
}

export function getCacheKeyForDynamicParam(
  paramValue: RouteParamValue
): string {
  // This needs to match the logic in get-dynamic-param.ts, until we're able to
  // unify the various implementations so that these are always computed on
  // the client.
  if (typeof paramValue === 'string') {
    return paramValue
  } else if (paramValue === null) {
    return ''
  } else {
    return paramValue.join('/')
  }
}

export function urlToUrlWithoutFlightMarker(url: URL): URL {
  const urlWithoutFlightParameters = new URL(url)
  urlWithoutFlightParameters.searchParams.delete(NEXT_RSC_UNION_QUERY)
  if (process.env.NODE_ENV === 'production') {
    if (
      process.env.__NEXT_CONFIG_OUTPUT === 'export' &&
      urlWithoutFlightParameters.pathname.endsWith('.txt')
    ) {
      const { pathname } = urlWithoutFlightParameters
      // Undo the marker appended in `fetchServerResponse`, which is keyed on
      // whether the requested pathname ended with a slash: `index.txt` for
      // `/foo/`, `.txt` for `/foo`. Slicing off only `index.txt` keeps that
      // slash, then `normalizePathTrailingSlash` applies the configured
      // policy so we don't hand-roll a second one here.
      const length = pathname.endsWith('/index.txt') ? 9 : 4
      urlWithoutFlightParameters.pathname = normalizePathTrailingSlash(
        pathname.slice(0, -length)
      )
    }
  }
  return urlWithoutFlightParameters
}

export function getParamValueFromCacheKey(
  paramCacheKey: string,
  paramType: DynamicParamTypesShort
) {
  // Turn the cache key string sent by the server (as part of FlightRouterState)
  // into a value that can be passed to `useParams` and client components.
  const isCatchAll = paramType === 'c' || paramType === 'oc'
  if (isCatchAll) {
    // Catch-all param keys are a concatenation of the path segments.
    // See equivalent logic in `getSelectedParams`.
    // TODO: We should just pass the array directly, rather than concatenate
    // it to a string and then split it back to an array. It needs to be an
    // array in some places, like when passing a key React, but we can convert
    // it at runtime in those places.
    return paramCacheKey.split('/')
  }
  return paramCacheKey
}

export function urlSearchParamsToParsedUrlQuery(
  searchParams: URLSearchParams
): ParsedUrlQuery {
  // Converts a URLSearchParams object to the same type used by the server when
  // creating search params props, i.e. the type returned by Node's
  // "querystring" module.
  const result: ParsedUrlQuery = {}
  for (const [key, value] of searchParams.entries()) {
    if (result[key] === undefined) {
      result[key] = value
    } else if (Array.isArray(result[key])) {
      result[key].push(value)
    } else {
      result[key] = [result[key], value]
    }
  }
  return result
}
