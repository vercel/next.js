import { hexHash } from '../../hash'
import type {
  NEXT_ROUTER_PREFETCH_STATIC,
  NEXT_ROUTER_PREFETCH_RUNTIME_PREFETCH,
  NEXT_ROUTER_PREFETCH_RUNTIME_SHELL,
  NEXT_ROUTER_PREFETCH_RUNTIME_NAVIGATION,
} from '../../../../client/components/app-router-headers'

export const CACHE_BUSTING_SEARCH_PARAM_DIGEST_BYTES = 12
const textEncoder = new TextEncoder()

type PrefetchHeader =
  | typeof NEXT_ROUTER_PREFETCH_STATIC
  | typeof NEXT_ROUTER_PREFETCH_RUNTIME_PREFETCH
  | typeof NEXT_ROUTER_PREFETCH_RUNTIME_SHELL
  | typeof NEXT_ROUTER_PREFETCH_RUNTIME_NAVIGATION
  | '0'
  | undefined

type HeaderVal = string | string[] | undefined

function norm(v: HeaderVal): string {
  return v === undefined ? '0' : Array.isArray(v) ? v.join(',') : v
}

export function createCacheBustingSearchParamInput(
  prefetchHeader: PrefetchHeader,
  segmentPrefetchHeader: HeaderVal,
  stateTreeHeader: HeaderVal,
  nextUrlHeader: HeaderVal
): string | null {
  if (
    (!prefetchHeader || prefetchHeader === '0') &&
    segmentPrefetchHeader === undefined &&
    stateTreeHeader === undefined &&
    nextUrlHeader === undefined
  ) {
    return null
  }

  return `${prefetchHeader ?? '0'},${norm(segmentPrefetchHeader)},${norm(stateTreeHeader)},${norm(nextUrlHeader)}`
}

export async function computeCacheBustingSearchParam(
  prefetchHeader: PrefetchHeader,
  segmentPrefetchHeader: HeaderVal,
  stateTreeHeader: HeaderVal,
  nextUrlHeader: HeaderVal
): Promise<string> {
  const input = createCacheBustingSearchParamInput(
    prefetchHeader,
    segmentPrefetchHeader,
    stateTreeHeader,
    nextUrlHeader
  )
  if (input === null) {
    return ''
  }

  // Truncate SHA-256 to 96 bits to keep `_rsc` compact
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    textEncoder.encode(input)
  )
  const bytes = new Uint8Array(
    digest,
    0,
    CACHE_BUSTING_SEARCH_PARAM_DIGEST_BYTES
  )
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

export function computeLegacyCacheBustingSearchParam(
  prefetchHeader: PrefetchHeader,
  segmentPrefetchHeader: HeaderVal,
  stateTreeHeader: HeaderVal,
  nextUrlHeader: HeaderVal
): string {
  const input = createCacheBustingSearchParamInput(
    prefetchHeader,
    segmentPrefetchHeader,
    stateTreeHeader,
    nextUrlHeader
  )
  return input === null ? '' : hexHash(input)
}
