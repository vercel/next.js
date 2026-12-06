import {
  PrefetchHint,
  type FlightRouterState,
} from '../../shared/lib/app-router-types'
import { NOT_FOUND_SEGMENT_KEY } from '../../shared/lib/segment'
import {
  FreshnessPolicy,
  createInitialRenderTreeForHydration,
  startPPRNavigation,
  type NavigationRequestAccumulation,
} from './render-tree'
import { UnknownDynamicStaleTime } from './segment-cache/bfcache'
import {
  createRootRouteTree,
  segmentCacheMap,
  type NormalizedSearch,
} from './segment-cache/cache'
import { createNavigationSeed } from './segment-cache/decode-server-response'

function createPageTree(): FlightRouterState {
  return [
    '',
    {
      children: ['__PAGE__', {}],
    },
    null,
    null,
    PrefetchHint.IsRootLayoutOrAbove,
  ]
}

function createNotFoundTree(isGlobalNotFound: boolean): FlightRouterState {
  return [
    '',
    {
      children: [
        NOT_FOUND_SEGMENT_KEY,
        {
          children: ['__PAGE__', {}],
        },
        null,
        null,
        isGlobalNotFound ? PrefetchHint.IsGlobalNotFound : 0,
      ],
    },
    null,
    null,
    PrefetchHint.IsRootLayoutOrAbove,
  ]
}

function runNavigation(
  fromUrl: string,
  fromState: FlightRouterState,
  toState: FlightRouterState
) {
  const now = 1000
  const renderedSearch = '' as NormalizedSearch

  const currentSeed = createNavigationSeed(
    now,
    fromState,
    null,
    null,
    true,
    null,
    renderedSearch,
    null,
    UnknownDynamicStaleTime
  )
  const initialNavigation = createInitialRenderTreeForHydration(
    now,
    currentSeed.root,
    currentSeed.dynamicStaleAt
  )
  const currentRoot = createRootRouteTree(
    initialNavigation.tree.node,
    initialNavigation.head.node
  )

  const nextSeed = createNavigationSeed(
    now,
    toState,
    null,
    null,
    true,
    null,
    renderedSearch,
    null,
    UnknownDynamicStaleTime
  )

  const accumulation: NavigationRequestAccumulation = {
    separateRefreshUrls: null,
    scrollRef: null,
  }

  return startPPRNavigation(
    now,
    new URL(fromUrl, 'http://localhost'),
    renderedSearch,
    currentRoot,
    nextSeed.root,
    FreshnessPolicy.Default,
    nextSeed.dynamicStaleAt,
    false,
    accumulation,
    segmentCacheMap,
    false,
    null
  )
}

describe('startPPRNavigation not-found handling', () => {
  it('performs client-side navigation to and from regular not-found routes sharing the root layout', () => {
    const homeTree = createPageTree()
    const regularNotFoundTree = createNotFoundTree(false)

    expect(
      runNavigation('/does-not-exist', regularNotFoundTree, homeTree)
    ).not.toBeNull()
    expect(runNavigation('/', homeTree, regularNotFoundTree)).not.toBeNull()
  })

  it('falls back to full-page navigation to and from global-not-found routes', () => {
    const homeTree = createPageTree()
    const globalNotFoundTree = createNotFoundTree(true)

    expect(
      runNavigation('/does-not-exist', globalNotFoundTree, homeTree)
    ).toBeNull()
    expect(runNavigation('/', homeTree, globalNotFoundTree)).toBeNull()
  })

  it('falls back to full-page navigation when regular not-found and target route have different root layouts', () => {
    const groupRouteTree: FlightRouterState = [
      '',
      {
        children: [
          '(group)',
          {
            children: ['__PAGE__', {}],
          },
          null,
          null,
          PrefetchHint.IsRootLayoutOrAbove,
        ],
      },
      null,
      null,
      PrefetchHint.IsRootLayoutOrAbove,
    ]
    const regularNotFoundTree = createNotFoundTree(false)

    expect(
      runNavigation('/does-not-exist', regularNotFoundTree, groupRouteTree)
    ).toBeNull()
    expect(
      runNavigation('/group', groupRouteTree, regularNotFoundTree)
    ).toBeNull()
  })
})
