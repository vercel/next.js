import {
  ROOT_SEGMENT_REQUEST_KEY,
  HEAD_REQUEST_KEY,
} from '../../packages/next/src/shared/lib/segment-cache/segment-value-encoding'
import type { NormalizedSearch } from '../../packages/next/src/client/components/segment-cache/cache-key'
import { createRouteTreeNode } from '../../packages/next/src/client/components/segment-cache/decode-server-response'
import { createRootRouteTree } from '../../packages/next/src/client/components/segment-cache/cache'
import type {
  CacheNode,
  FlightRouterState,
} from '../../packages/next/src/shared/lib/app-router-types'
import { resetPreviousNavigationDidMismatch } from '../../packages/next/src/client/components/render-tree'
import { navigateToKnownRoute } from '../../packages/next/src/client/components/app-router-state'
import { refreshReducer } from '../../packages/next/src/client/components/router-reducer/reducers/refresh-reducer'
import { serverPatchReducer } from '../../packages/next/src/client/components/router-reducer/reducers/server-patch-reducer'
import { ACTION_SERVER_PATCH } from '../../packages/next/src/client/components/router-reducer/router-reducer-types'

jest.mock('../../packages/next/src/client/components/render-tree', () => ({
  didPreviousNavigationMismatch: jest.fn(
    (requestedUrl: URL) => requestedUrl.href === url.href
  ),
  resetPreviousNavigationDidMismatch: jest.fn(),
  getCurrentNavigationLock: jest.fn(() => null),
}))
jest.mock('../../packages/next/src/client/components/app-router-state', () => ({
  completeHardNavigation: jest.fn(),
  navigateToKnownRoute: jest.fn(),
}))
jest.mock(
  '../../packages/next/src/client/components/router-reducer/reducers/refresh-reducer',
  () => ({ refreshReducer: jest.fn() })
)

const url = new URL('https://example.com/?v=guard')
const originalTree: FlightRouterState = ['', {}]

function createRoot() {
  const createNode = (requestKey: typeof ROOT_SEGMENT_REQUEST_KEY) => {
    const node = createRouteTreeNode<CacheNode>(
      '',
      false,
      requestKey,
      null,
      '?v=guard' as NormalizedSearch,
      null,
      { metadataVaryPath: null, treeDivergedFromBase: false }
    )
    node.data = {
      rsc: null,
      prefetchRsc: null,
      varyParams: null,
      scrollRef: null,
      bfcacheId: 0,
    }
    return node
  }
  return createRootRouteTree(
    createNode(ROOT_SEGMENT_REQUEST_KEY),
    createNode(HEAD_REQUEST_KEY)
  )
}

type ReducerInput = Parameters<typeof serverPatchReducer>[0]
type Patch = Parameters<typeof serverPatchReducer>[1]

const { FreshnessPolicy } = jest.requireActual<
  typeof import('../../packages/next/src/client/components/render-tree')
>('../../packages/next/src/client/components/render-tree')

function createState(
  canonicalUrl: string,
  tree: FlightRouterState
): ReducerInput {
  return {
    tree,
    root: createRoot(),
    canonicalUrl: new URL(canonicalUrl).href,
    renderedSearch: '?v=guard',
    pushRef: {
      pendingPush: false,
      mpaNavigation: false,
      preserveCustomHistoryState: false,
    },
    scrollRef: {
      scrollRef: null,
      forceScroll: false,
      onlyHashChange: false,
    },
    nextUrl: null,
    previousNextUrl: null,
    debugInfo: null,
  }
}

function createPatch(
  previousTree: FlightRouterState,
  requestedUrl: URL = url,
  canonicalUrl: URL = requestedUrl
): Patch {
  return {
    type: ACTION_SERVER_PATCH,
    previousTree,
    url: canonicalUrl,
    requestedUrl,
    nextUrl: null,
    seed: {
      root: createRootRouteTree(null, null),
      renderedSearch: '?v=guard' as NormalizedSearch,
      dynamicStaleAt: 0,
      treeDivergedFromBase: false,
    },
    mpa: false,
    navigateType: 'replace',
    freshnessPolicy: FreshnessPolicy.RefreshAll,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { origin: url.origin },
  })
  jest.mocked(refreshReducer).mockImplementation((state) => state)
  jest.mocked(navigateToKnownRoute).mockImplementation((_now, state) => state)
})

describe('server-patch consecutive same-URL mismatches', () => {
  it('preserves the consecutive-mismatch fallback when a same-URL retry is superseded', async () => {
    // A refresh replaces the tree while this same-URL retry is in flight.
    const pendingState = createState(url.href, ['', {}])
    const firstMismatch = createPatch(originalTree)

    expect(await serverPatchReducer(pendingState, firstMismatch)).toBe(
      pendingState
    )
    expect(refreshReducer).toHaveBeenCalledTimes(1)
    // An abandoned retry at the same URL must preserve the previous mismatch's
    // tracking. The browser regression separately verifies the hard fallback.
    expect(resetPreviousNavigationDidMismatch).not.toHaveBeenCalled()
  })

  it('preserves the guard when a redirect changes the retry URL but not the requested URL', async () => {
    const pendingState = createState(url.href, ['', {}])
    // The URL returned by the server is the redirect target, not the URL that
    // the navigation requested. That distinction must not reset the guard.
    await serverPatchReducer(
      pendingState,
      createPatch(
        originalTree,
        url,
        new URL('https://example.com/redirected?v=guard')
      )
    )
    expect(resetPreviousNavigationDidMismatch).not.toHaveBeenCalled()
  })

  it('resets the guard when the requested URL changed, even if the response redirected', async () => {
    const pendingState = createState(url.href, ['', {}])
    await serverPatchReducer(
      pendingState,
      createPatch(
        originalTree,
        new URL('https://example.com/?v=next'),
        new URL('https://example.com/redirected?v=next')
      )
    )
    expect(resetPreviousNavigationDidMismatch).toHaveBeenCalledTimes(1)
  })

  it('retains the same-request guard across a redirect to another URL', async () => {
    const pendingState = createState('https://example.com/redirected?v=guard', [
      '',
      {},
    ])
    await serverPatchReducer(pendingState, createPatch(originalTree))
    // Comparing the current URL to the requested URL would incorrectly clear
    // the guard here. The identity of the previous request must decide.
    expect(resetPreviousNavigationDidMismatch).not.toHaveBeenCalled()
  })

  it('does not reset the guard for an unsuperseded retry', async () => {
    const pendingState = createState(url.href, originalTree)
    await serverPatchReducer(pendingState, createPatch(originalTree))
    expect(resetPreviousNavigationDidMismatch).not.toHaveBeenCalled()
    expect(navigateToKnownRoute).toHaveBeenCalledTimes(1)
  })
})
