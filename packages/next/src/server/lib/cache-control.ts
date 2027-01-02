import type { ServerResponse } from 'http'
import { CACHE_ONE_YEAR_SECONDS } from '../../lib/constants'

/**
 * The revalidate option used internally for pages. A value of `false` means
 * that the page should not be revalidated. A number means that the page
 * should be revalidated after the given number of seconds (this also includes
 * `1` which means to revalidate after 1 second). A value of `0` is not a valid
 * value for this option.
 */
export type Revalidate = number | false

export interface CacheControl {
  revalidate: Revalidate
  expire: number | undefined
}

export function getCacheControlHeader({
  revalidate,
  expire,
}: CacheControl): string {
  const swrHeader =
    typeof revalidate === 'number' &&
    expire !== undefined &&
    revalidate < expire
      ? `, stale-while-revalidate=${expire - revalidate}`
      : ''

  if (revalidate === 0) {
    return 'private, no-cache, no-store, max-age=0, must-revalidate'
  } else if (typeof revalidate === 'number') {
    return `s-maxage=${revalidate}${swrHeader}`
  }

  return `s-maxage=${CACHE_ONE_YEAR_SECONDS}${swrHeader}`
}

/**
 * Returns the `Cache-Control` header for a response that may be served from the
 * response cache. The cached content is shared, but the proxy and `headers` in
 * `next.config.js` can add a `Set-Cookie` header for the current request. A
 * shared cache that stores such a response would send one user's cookie to
 * other users, so it must not be stored.
 */
export function getResponseCacheControlHeader(
  res: Pick<ServerResponse, 'getHeader'>,
  cacheControl: CacheControl
): string {
  return getCacheControlHeader(
    res.getHeader('Set-Cookie')
      ? { revalidate: 0, expire: undefined }
      : cacheControl
  )
}
