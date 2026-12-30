'use client'

import {
  computeCacheBustingSearchParam,
  computeLegacyCacheBustingSearchParam,
} from '../../../shared/lib/router/utils/cache-busting-search-param'
import {
  NEXT_ROUTER_PREFETCH_HEADER,
  NEXT_ROUTER_SEGMENT_PREFETCH_HEADER,
  NEXT_ROUTER_STATE_TREE_HEADER,
  NEXT_URL,
  NEXT_RSC_UNION_QUERY,
} from '../app-router-headers'
import type { RequestHeaders } from './fetch-server-response'

export const setCacheBustingSearchParam = async (
  url: URL,
  headers: RequestHeaders
): Promise<void> => {
  const fn =
    typeof globalThis.crypto?.subtle?.digest === 'function'
      ? computeCacheBustingSearchParam
      : computeLegacyCacheBustingSearchParam
  setCacheBustingSearchParamWithHash(
    url,
    await fn(
      headers[NEXT_ROUTER_PREFETCH_HEADER],
      headers[NEXT_ROUTER_SEGMENT_PREFETCH_HEADER],
      headers[NEXT_ROUTER_STATE_TREE_HEADER],
      headers[NEXT_URL]
    )
  )
}

export const setCacheBustingSearchParamWithHash = (
  url: URL,
  hash: string
): void => {
  // Preserve `%20` instead of `URLSearchParams`'s `+` encoding.
  const s = url.search
  const prefix = `${NEXT_RSC_UNION_QUERY}=`
  const pairs = (s.startsWith('?') ? s.slice(1) : s)
    .split('&')
    .filter((pair) => pair && !pair.startsWith(prefix))

  pairs.push(hash ? `${prefix}${hash}` : NEXT_RSC_UNION_QUERY)
  url.search = `?${pairs.join('&')}`
}
