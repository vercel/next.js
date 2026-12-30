import { DYNAMIC_STALETIME_MS } from '../router-reducer/reducers/navigate-reducer'
import type { CacheNode } from '../../../shared/lib/app-router-types'
import type { VaryParams } from '../../../shared/lib/segment-cache/vary-params-decoding'
import type { VaryPath } from './vary-path'
import {
  setInCacheMap,
  getFromCacheMap,
  EntryStatus,
  type UnknownMapEntry,
  type CacheMap,
  createCacheMap,
} from './cache-map'

export const UnknownDynamicStaleTime = -1

export function computeDynamicStaleAt(
  now: number,
  dynamicStaleTimeSeconds: number
): number {
  return (
    now +
    (dynamicStaleTimeSeconds !== UnknownDynamicStaleTime
      ? dynamicStaleTimeSeconds * 1000
      : DYNAMIC_STALETIME_MS)
  )
}

export type BFCacheEntry = {
  rsc: React.ReactNode | null
  prefetchRsc: React.ReactNode | null
  varyParams: VaryParams | null
  bfcacheId: number
  ref: UnknownMapEntry | null
  size: number
  navigatedAt: number
  staleAt: number
  version: number
  status: EntryStatus.Fulfilled
}

const bfcacheMap: CacheMap<BFCacheEntry> = createCacheMap()
let currentBfCacheVersion = 0

export function getBFCacheVersion(): number {
  return currentBfCacheVersion
}

export function invalidateBfCache(): void {
  if (typeof window !== 'undefined') {
    currentBfCacheVersion++
  }
}

export function writeToBFCache(
  now: number,
  varyPath: VaryPath,
  cacheNode: CacheNode,
  dynamicStaleAt: number
): void {
  if (typeof window === 'undefined') return

  setInCacheMap(
    bfcacheMap,
    varyPath,
    {
      rsc: cacheNode.rsc,
      prefetchRsc: cacheNode.prefetchRsc,
      varyParams: cacheNode.varyParams,
      bfcacheId: cacheNode.bfcacheId,
      ref: null,
      size: 100,
      navigatedAt: now,
      staleAt: dynamicStaleAt,
      version: currentBfCacheVersion,
      status: EntryStatus.Fulfilled,
    },
    false
  )
}

function getBFCache(now: number, varyPath: VaryPath): BFCacheEntry | null {
  return typeof window === 'undefined'
    ? null
    : getFromCacheMap(
        now,
        currentBfCacheVersion,
        bfcacheMap,
        varyPath,
        false,
        false
      )
}

export function updateBFCacheEntryFromDynamicResponse(
  varyPath: VaryPath,
  cacheNode: CacheNode,
  newStaleAt: number
): void {
  const entry = getBFCache(-1, varyPath)
  if (entry !== null && entry.rsc === cacheNode.rsc) {
    entry.staleAt = newStaleAt
    entry.varyParams = cacheNode.varyParams
  }
}

export function readFromBFCache(varyPath: VaryPath): BFCacheEntry | null {
  return getBFCache(-1, varyPath)
}

export function readFromBFCacheSincePreparedAt(
  preparedAt: number,
  varyPath: VaryPath
): BFCacheEntry | null {
  const entry = getBFCache(-1, varyPath)
  return entry !== null && entry.navigatedAt >= preparedAt ? entry : null
}

export function readFromBFCacheDuringRegularNavigation(
  now: number,
  varyPath: VaryPath
): BFCacheEntry | null {
  return getBFCache(now, varyPath)
}
