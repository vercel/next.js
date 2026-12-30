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
  return getRenderedSearchFromQuery(
    searchParamsToUrlQuery(new URLSearchParams(search))
  ) as NormalizedSearch
}

export function getRenderedSearch(
  response: RSCResponse | Response
): NormalizedSearch {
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
  return (
    (response.headers.get(
      NEXT_REWRITTEN_PATH_HEADER
    ) as NormalizedPathname | null) ??
    stripBasePath(urlToUrlWithoutFlightMarker(new URL(response.url)).pathname)
  )
}

export function getPathnameFromRequestURL(url: URL): NormalizedPathname {
  return stripBasePath(url.pathname)
}

export function canonicalizeURLPart(part: string): string {
  try {
    return encodeURIComponent(decodeURIComponent(part))
  } catch {
    return part
  }
}

export function parseDynamicParamFromURLPart(
  paramType: DynamicParamTypesShort,
  pathnameParts: Array<string>,
  partIndex: number
): RouteParamValue {
  const isCatchall = paramType[0] === 'c' || paramType === 'oc'
  if (partIndex >= pathnameParts.length) {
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
  return !(
    segment === ROOT_SEGMENT_REQUEST_KEY ||
    segment === PAGE_SEGMENT_KEY ||
    (segment[0] === '(' && segment.endsWith(')')) ||
    segment === DEFAULT_SEGMENT_KEY ||
    segment === '/_not-found'
  )
}

export function getCacheKeyForDynamicParam(
  paramValue: RouteParamValue
): string {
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
    const length = pathname.endsWith('/index.txt') ? 9 : 4
    clean.pathname = normalizePathTrailingSlash(pathname.slice(0, -length))
  }
  return clean
}

export function getParamValueFromCacheKey(
  paramCacheKey: string,
  paramType: DynamicParamTypesShort
) {
  return paramType === 'c' || paramType === 'oc'
    ? paramCacheKey.split('/')
    : paramCacheKey
}
