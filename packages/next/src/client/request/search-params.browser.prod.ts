import type { SearchParams } from '../../server/request/search-params'

interface CacheLifetime {}
const CachedSearchParams = new WeakMap<CacheLifetime, Promise<SearchParams>>()

function makeUntrackedSearchParams(
  underlyingSearchParams: SearchParams
): Promise<SearchParams> {
  const cachedSearchParams = CachedSearchParams.get(underlyingSearchParams)
  if (cachedSearchParams) {
    return cachedSearchParams
  }

  const promise: Promise<SearchParams> & {
    status?: 'fulfilled'
    value?: SearchParams
  } = Promise.resolve(underlyingSearchParams)
  // Mark it as fulfilled the way React does once it has tracked it, so `use()`
  // can unwrap it without suspending.
  promise.status = 'fulfilled'
  promise.value = underlyingSearchParams
  CachedSearchParams.set(underlyingSearchParams, promise)

  return promise
}

export function createRenderSearchParamsFromClient(
  underlyingSearchParams: SearchParams
): Promise<SearchParams> {
  return makeUntrackedSearchParams(underlyingSearchParams)
}
