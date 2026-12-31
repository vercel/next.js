import type { SearchParams } from '../../server/request/search-params'
import { makeUntrackedClientPromise } from './params.browser.prod'

export function createRenderSearchParamsFromClient(
  underlyingSearchParams: SearchParams
): Promise<SearchParams> {
  return makeUntrackedClientPromise(underlyingSearchParams)
}
