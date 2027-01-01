import type {
  CacheNode,
  FlightRouterState,
  InitialRSCPayload,
} from '../../shared/lib/app-router-types'
import type { ClientInstrumentationModules } from '../router-transition-types'
import type { NormalizedSearch } from './segment-cache/cache-key'
import type { RootRouteTree } from './segment-cache/route-tree'

export type PendingInitialHydrationSeed = {
  navigatedAt: number
  pathname: string
  search: NormalizedSearch
  initialRoot: RootRouteTree<CacheNode>
  dynamicStaleTimeSeconds: number
  initialCouldBeIntercepted: boolean
  canonicalUrl: string
  renderedSearch: NormalizedSearch
  supportsPerSegmentPrefetching: boolean
  payloadForCacheWrite: {
    t: InitialRSCPayload['t']
    r: InitialRSCPayload['r']
    s: InitialRSCPayload['s']
    a: InitialRSCPayload['a']
    p: InitialRSCPayload['p']
  }
  isPartial: boolean
  initialRSCPayloadChunks: Array<Uint8Array> | null
  initialTree: FlightRouterState
}

function createDeferredSlot<T>(): [
  (value: T) => void,
  (handler: (value: T) => void) => void,
] {
  let pending: T | null = null
  let handler: ((value: T) => void) | null = null
  return [
    (value) => {
      if (handler !== null) handler(value)
      else pending = value
    },
    (fn) => {
      handler = fn
      if (pending !== null) {
        const value = pending
        pending = null
        fn(value)
      }
    },
  ]
}

export const [
  setPendingInitialHydrationSeed,
  registerInitialHydrationSeedHandler,
] = createDeferredSlot<PendingInitialHydrationSeed>()

export const [
  setPendingInstrumentationModules,
  registerInstrumentationInitializer,
] = createDeferredSlot<ClientInstrumentationModules>()

let visibleLinksPinger:
  | ((nextUrl: string | null, root: RootRouteTree<CacheNode>) => void)
  | null = null

export function registerVisibleLinksPinger(
  fn: (nextUrl: string | null, root: RootRouteTree<CacheNode>) => void
): void {
  visibleLinksPinger = fn
}

export function pingVisibleLinksIfLoaded(
  nextUrl: string | null,
  root: RootRouteTree<CacheNode>
): void {
  visibleLinksPinger?.(nextUrl, root)
}
