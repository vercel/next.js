import { pageShared } from './page-shared'
import { asyncShared } from './async-shared'

// Tracked: the first level of nested dynamic imports of `/client-dynamic`.
export const asyncA = 'acg:async-a'

export const asyncAValues = [pageShared, asyncShared, asyncA]

export function loadAsyncB() {
  return import('./async-b')
}
