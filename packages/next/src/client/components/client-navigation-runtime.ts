// Lazy-loaded client navigation, prefetching, and segment-cache runtime.
// Loaded on demand after hydration (on first <Link>/<Form> mount or first
// router operation) in production builds so initial page hydration does not
// eagerly bundle the full navigation and prefetching engine.

import type { CacheNode } from '../../shared/lib/app-router-types'
import { reducer } from './router-reducer/router-reducer'
import {
  navigate,
  push,
  replace,
  prepare,
  traverse,
  restore,
  refresh,
  hmrRefresh,
} from './sequential-router-queue'
import { prefetchRoute } from './prefetch'
import {
  schedulePrefetchTask,
  cancelPrefetchTask,
  reschedulePrefetchTask,
  isPrefetchTaskDirty,
} from './segment-cache/scheduler'
import { discoverKnownRoute } from './segment-cache/optimistic-routes'
import {
  bufferAndWriteNavigationResponse,
  segmentCacheMap,
} from './segment-cache/cache'
import type { RouteTree } from './segment-cache/route-tree'
import { computeDynamicStaleAt, writeToBFCache } from './segment-cache/bfcache'
import { initializeRouterTransitionModules } from './router-transition'
import {
  registerInitialHydrationSeedHandler,
  registerInstrumentationInitializer,
} from './client-runtime-hooks'

function seedBFCacheSubtree(
  navigatedAt: number,
  node: RouteTree<CacheNode>,
  dynamicStaleAt: number
): void {
  writeToBFCache(navigatedAt, node.varyPath, node.data, dynamicStaleAt)
  if (node.slots !== null) {
    for (const child of node.slots.values()) {
      seedBFCacheSubtree(navigatedAt, child, dynamicStaleAt)
    }
  }
}

export let initialHydrationReady: Promise<void> | null = null

if (typeof window !== 'undefined') {
  registerInstrumentationInitializer(initializeRouterTransitionModules)
  registerInitialHydrationSeedHandler((seed) => {
    const dynamicStaleAt = computeDynamicStaleAt(
      seed.navigatedAt,
      seed.dynamicStaleTimeSeconds
    )
    seedBFCacheSubtree(seed.navigatedAt, seed.initialRoot.tree, dynamicStaleAt)
    seedBFCacheSubtree(seed.navigatedAt, seed.initialRoot.head, dynamicStaleAt)

    const now = Date.now()
    discoverKnownRoute(
      now,
      seed.pathname,
      seed.search,
      null,
      null,
      seed.initialRoot,
      seed.initialCouldBeIntercepted,
      seed.canonicalUrl,
      seed.renderedSearch,
      seed.supportsPerSegmentPrefetching,
      false
    )
    initialHydrationReady = bufferAndWriteNavigationResponse(
      now,
      seed.payloadForCacheWrite,
      seed.isPartial,
      seed.initialRSCPayloadChunks,
      seed.initialTree,
      seed.renderedSearch,
      segmentCacheMap
    ).catch(() => {})
  })
}

export {
  reducer,
  navigate,
  push,
  replace,
  prepare,
  traverse,
  restore,
  refresh,
  hmrRefresh,
  prefetchRoute,
  schedulePrefetchTask,
  cancelPrefetchTask,
  reschedulePrefetchTask,
  isPrefetchTaskDirty,
}
