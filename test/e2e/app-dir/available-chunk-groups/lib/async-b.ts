import { layoutShared } from './layout-shared'
import { pageShared } from './page-shared'
import { asyncShared } from './async-shared'

// Tracked: the second level of nested dynamic imports of `/client-dynamic`,
// loaded from `async-a`.
export const asyncB = 'acg:async-b'

export const asyncBValues = [layoutShared, pageShared, asyncShared, asyncB]
