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

let pendingHydrationSeed: PendingInitialHydrationSeed | null = null
let hydrationSeedHandler: ((seed: PendingInitialHydrationSeed) => void) | null =
  null

export function setPendingInitialHydrationSeed(
  seed: PendingInitialHydrationSeed
): void {
  if (hydrationSeedHandler !== null) {
    hydrationSeedHandler(seed)
  } else {
    pendingHydrationSeed = seed
  }
}

export function registerInitialHydrationSeedHandler(
  handler: (seed: PendingInitialHydrationSeed) => void
): void {
  hydrationSeedHandler = handler
  if (pendingHydrationSeed !== null) {
    const seed = pendingHydrationSeed
    pendingHydrationSeed = null
    handler(seed)
  }
}

let pendingInstrumentation: ClientInstrumentationModules | null = null
let instrumentationInitializer:
  | ((modules: ClientInstrumentationModules) => void)
  | null = null

export function setPendingInstrumentationModules(
  modules: ClientInstrumentationModules
): void {
  if (instrumentationInitializer !== null) {
    instrumentationInitializer(modules)
  } else {
    pendingInstrumentation = modules
  }
}

export function registerInstrumentationInitializer(
  init: (modules: ClientInstrumentationModules) => void
): void {
  instrumentationInitializer = init
  if (pendingInstrumentation !== null) {
    const mods = pendingInstrumentation
    pendingInstrumentation = null
    init(mods)
  }
}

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
