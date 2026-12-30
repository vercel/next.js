import type { InitialRSCPayload } from '../../../shared/lib/app-router-types'
import { createHrefFromUrl } from './create-href-from-url'
import { extractPathFromFlightRouterState } from './compute-changed-path'
import type { AppRouterState } from './router-reducer-types'
import { transportNodeToFlightRouterState } from '../../../shared/lib/rsc-transport'
import { hydrateInitialTransportData } from '../initial-render-tree'
import { setPendingInitialHydrationSeed } from '../client-runtime-hooks'
import type { NormalizedSearch } from '../segment-cache/cache-key'

export interface InitialRouterStateParameters {
  navigatedAt: number
  initialRSCPayload: InitialRSCPayload
  initialRSCPayloadChunks: Array<Uint8Array> | null
  location: Location | null
}

export function createInitialRouterState({
  navigatedAt,
  initialRSCPayload,
  initialRSCPayloadChunks,
  location,
}: InitialRouterStateParameters): AppRouterState {
  const {
    c: initialCanonicalUrlParts,
    t: initialTransportData,
    q: initialRenderedSearch,
    i: initialCouldBeIntercepted,
    S: initialSupportsPerSegmentPrefetching,
    s: initialStaleTime,
    u: initialRuntimeDataAccessed,
    r: initialRootVaryParams,
    a: initialShellByteLength,
    p: initialRuntimePrefetchStream,
    d: initialDynamicStaleTimeSeconds,
  } = initialRSCPayload

  const renderedSearch = initialRenderedSearch as NormalizedSearch
  const initialTree = transportNodeToFlightRouterState(
    initialTransportData.t,
    initialRenderedSearch
  )

  const canonicalUrl = location
    ? createHrefFromUrl(location)
    : initialCanonicalUrlParts.join('/')

  const hydrated = hydrateInitialTransportData(
    initialTransportData,
    renderedSearch
  )

  if (location !== null) {
    setPendingInitialHydrationSeed({
      navigatedAt,
      pathname: location.pathname,
      search: location.search as NormalizedSearch,
      initialRoot: hydrated.root,
      dynamicStaleTimeSeconds: initialDynamicStaleTimeSeconds ?? -1,
      initialCouldBeIntercepted,
      canonicalUrl,
      renderedSearch,
      supportsPerSegmentPrefetching: initialSupportsPerSegmentPrefetching,
      payloadForCacheWrite: {
        t: initialTransportData,
        r: initialRootVaryParams,
        s: initialStaleTime,
        a: initialShellByteLength,
        p: initialRuntimePrefetchStream,
      },
      isPartial:
        initialStaleTime === undefined ||
        initialRuntimeDataAccessed === undefined,
      initialRSCPayloadChunks,
      initialTree,
    })
  }

  return {
    tree: hydrated.tree,
    root: hydrated.root,
    pushRef: {
      pendingPush: false,
      mpaNavigation: false,
      preserveCustomHistoryState: true,
    },
    scrollRef: {
      scrollRef: null,
      forceScroll: false,
      onlyHashChange: false,
    },
    canonicalUrl,
    renderedSearch: initialRenderedSearch,
    nextUrl:
      (extractPathFromFlightRouterState(initialTree) || location?.pathname) ??
      null,
    previousNextUrl: null,
    debugInfo: null,
  }
}
