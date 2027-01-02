// Lazy-loaded client navigation, prefetching, and segment-cache runtime.
// Loaded on demand after hydration (on first <Link>/<Form> mount or first
// router operation) in production builds so initial page hydration does not
// eagerly bundle the full navigation and prefetching engine.

import type { CacheNode } from '../../shared/lib/app-router-types'
import { createInitialRSCPayloadFromFallbackPrerender } from '../flight-data-helpers'
import { reducer } from './router-reducer/router-reducer'
import {
  navigate,
  push,
  replace,
  prepare as prepareQueue,
  traverse,
  restore,
  refresh,
  hmrRefresh as hmrRefreshQueue,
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

// Populated while the deferred initial segment-cache write is draining.
// Awaited only by deferred prefetch scheduling (never by loadNavigationRuntime,
// navigator operations, or lazyReducer) so initial-page segments are populated
// before the first viewport prefetch without blocking navigations.
export let initialCacheSeedReady: Promise<void> | null = null

if (typeof window !== 'undefined') {
  registerInstrumentationInitializer(initializeRouterTransitionModules)
  registerInitialHydrationSeedHandler((seed) => {
    const dynamicStaleAt = computeDynamicStaleAt(
      seed.navigatedAt,
      seed.dynamicStaleTimeSeconds
    )
    seedBFCacheSubtree(seed.navigatedAt, seed.initialRoot.tree, dynamicStaleAt)
    seedBFCacheSubtree(seed.navigatedAt, seed.initialRoot.head, dynamicStaleAt)

    // Preserve the hydration timestamp so cache expiration is computed from
    // when the initial payload arrived rather than when the lazy runtime loaded.
    const now = seed.navigatedAt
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
    const cacheWrite = bufferAndWriteNavigationResponse(
      now,
      seed.payloadForCacheWrite,
      seed.isPartial,
      seed.initialRSCPayloadChunks,
      seed.initialTree,
      seed.renderedSearch,
      segmentCacheMap
    ).catch(() => {})
    if (
      seed.payloadForCacheWrite.p != null ||
      (process.env.__NEXT_CACHE_COMPONENTS && !seed.isPartial)
    ) {
      const tracked = cacheWrite.finally(() => {
        if (initialCacheSeedReady === tracked) {
          initialCacheSeedReady = null
        }
      })
      initialCacheSeedReady = tracked
    }
  })
}

const prepare = process.env.__NEXT_PREPARE_NAVIGATION
  ? prepareQueue
  : (undefined as unknown as typeof prepareQueue)

const hmrRefresh =
  process.env.NODE_ENV === 'development'
    ? hmrRefreshQueue
    : (undefined as unknown as typeof hmrRefreshQueue)

export {
  createInitialRSCPayloadFromFallbackPrerender,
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
