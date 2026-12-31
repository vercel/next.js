'use client'

import type { RouteTree } from './segment-cache/cache'

import type { CacheNode } from '../../shared/lib/app-router-types'
import type { LoadingModuleData } from '../../shared/lib/app-router-types'
import type {
  FlightRouterState,
  FlightSegmentPath,
  Segment,
} from '../../shared/lib/app-router-types'
import type { ErrorComponent } from './error-boundary'

import type React from 'react'
import {
  Activity,
  useContext,
  use,
  Suspense,
  useDeferredValue,
  useLayoutEffect,
  useRef,
  type FragmentInstance,
} from 'react'
import { Fragment } from 'react/jsx-runtime'
import {
  LayoutRouterContext,
  GlobalLayoutRouterContext,
  TemplateContext,
} from '../../shared/lib/app-router-context.shared-runtime'
import { unresolvedThenable } from './unresolved-thenable'
import { ErrorBoundary } from './error-boundary'
import { disableSmoothScrollDuringRouteTransition } from '../../shared/lib/router/utils/disable-smooth-scroll'
import { RedirectBoundary } from './redirect-boundary'
import { HTTPAccessFallbackBoundary } from './http-access-fallback/error-boundary'
import {
  InstantValidationBoundaryContext,
  RenderValidationBoundaryAtThisLevel,
} from './instant-validation/boundary'
import { createSegmentKey } from './router-reducer/create-segment-key'
import {
  useRouterBFCache,
  type RouterBFCacheEntry,
} from './bfcache-state-manager'
import { normalizeAppPath } from '../../shared/lib/router/utils/app-paths'
import {
  NavigationPromisesContext,
  type NavigationPromises,
} from '../../shared/lib/hooks-client-context.shared-runtime'
import type { Params } from '../../server/request/params'
import { isDeferredRsc } from './initial-render-tree'

const enum ScrollTargetState {
  NoClientRects,
  InViewport,
  OutOfViewport,
}

/**
 * Resolve the root scroll padding used by the viewport check.
 *
 * Computed lengths serialize as pixels, but percentages remain relative to
 * the scrollport. Preserve the existing behavior for values that still
 * contain unresolved CSS math.
 */
function getScrollPaddingTopInPixels(
  htmlElement: HTMLElement,
  viewportHeight: number
): number {
  const raw = getComputedStyle(htmlElement).scrollPaddingTop
  const value = parseFloat(raw)
  return Number.isFinite(value) && value > 0
    ? raw.endsWith('px')
      ? value
      : raw.endsWith('%')
        ? (value / 100) * viewportHeight
        : 0
    : 0
}

function getScrollTargetState(
  instance: HTMLElement | FragmentInstance,
  viewportHeight: number,
  getScrollPaddingTop: () => number
): ScrollTargetState {
  const rects = instance.getClientRects()
  if (rects.length === 0) return ScrollTargetState.NoClientRects
  let elementTop = Infinity
  for (let i = 0; i < rects.length; i++) {
    const top = rects[i].top
    if (top < elementTop) elementTop = top
  }
  return elementTop >= getScrollPaddingTop() && elementTop <= viewportHeight
    ? ScrollTargetState.InViewport
    : ScrollTargetState.OutOfViewport
}

function isRenderedHashTarget(el: Element): boolean {
  return el.checkVisibility
    ? el.checkVisibility()
    : el.getClientRects().length > 0
}

function findRendered(list: NodeListOf<Element>): Element | null {
  for (let i = 0; i < list.length; i++) {
    if (isRenderedHashTarget(list[i])) {
      return list[i]
    }
  }
  return null
}

/**
 * Find the rendered DOM node for a hash fragment.
 * If `top` the page has to scroll to the top of the page. This mirrors the browser's behavior.
 * If the hash fragment is an id, the page has to scroll to the first rendered element with that id.
 * If the hash fragment is a name, the page has to scroll to the first rendered element with that name.
 */
function getHashFragmentDomNode(hashFragment: string): Element | null {
  // If the hash fragment is `top` the page has to scroll to the top of the page.
  if (hashFragment === 'top') {
    return document.body
  }

  // If the hash fragment is an id, scroll to the first rendered element with
  // that id. Start with the O(1) getElementById fast path; only fall back to
  // scanning all matching ids if the first match is hidden (e.g. an outgoing
  // segment inside a hidden <Activity> that shares the same id).
  const byId = document.getElementById(hashFragment)
  if (byId !== null) {
    if (isRenderedHashTarget(byId)) {
      return byId
    }
    const found = findRendered(
      document.querySelectorAll(`#${CSS.escape(hashFragment)}`)
    )
    if (found) {
      return found
    }
  }

  // If the hash fragment is a name, scroll to the first rendered element with
  // that name.
  return findRendered(document.getElementsByName(hashFragment))
}

function ScrollHandler({
  children,
  renderTree,
}: {
  children: React.ReactNode
  renderTree: RouteTree<CacheNode>
}) {
  const context = useContext(GlobalLayoutRouterContext)
  if (!context) {
    throw new Error(
      process.env.NODE_ENV !== 'production'
        ? 'invariant global layout router not mounted'
        : ''
    )
  }
  const scrollHandlerRef = context.scrollRef
  const childrenRef = useRef<FragmentInstance>(null)

  useLayoutEffect(() => {
    const scrollRef = scrollHandlerRef.forceScroll
      ? scrollHandlerRef.scrollRef
      : renderTree.data.scrollRef
    if (scrollRef === null) return

    const hashFragment = scrollRef.hashFragment
    const isRouteScrollPending = scrollRef.current
    if (!isRouteScrollPending && !hashFragment) return

    const scrollOpts = {
      dontForceLayout: true,
      onlyHashChange: scrollHandlerRef.onlyHashChange,
    }

    if (hashFragment) {
      const hashTarget = getHashFragmentDomNode(hashFragment)
      if (hashTarget !== null || renderTree.slots === null) {
        if (hashTarget !== null) {
          disableSmoothScrollDuringRouteTransition(
            () => hashTarget.scrollIntoView(),
            scrollOpts
          )
        }
        scrollRef.current = false
        scrollRef.hashFragment = null
        scrollHandlerRef.onlyHashChange = false
        return
      }
      if (!isRouteScrollPending) return
    }

    const instance = childrenRef.current
    if (instance === null) return

    let didHandleScroll = false
    disableSmoothScrollDuringRouteTransition(() => {
      const htmlElement = document.documentElement
      const viewportHeight = htmlElement.clientHeight
      let scrollPaddingTop: number | null = null
      const getScrollPaddingTop = () =>
        (scrollPaddingTop ??= getScrollPaddingTopInPixels(
          htmlElement,
          viewportHeight
        ))

      const initialTargetState = getScrollTargetState(
        instance,
        viewportHeight,
        getScrollPaddingTop
      )
      if (initialTargetState === ScrollTargetState.NoClientRects) return

      didHandleScroll = true
      scrollRef.current = false
      if (initialTargetState === ScrollTargetState.InViewport) return

      htmlElement.scrollTop = 0
      if (
        getScrollTargetState(instance, viewportHeight, getScrollPaddingTop) ===
        ScrollTargetState.OutOfViewport
      ) {
        instance.scrollIntoView()
      }
    }, scrollOpts)

    if (didHandleScroll && !hashFragment) {
      scrollHandlerRef.onlyHashChange = false
    }
  })

  return <Fragment ref={childrenRef}>{children}</Fragment>
}

function InnerLayoutRouter({
  tree,
  segmentPath,
  debugNameContext,
  renderTree,
  params,
  url,
  isActive,
}: {
  tree: FlightRouterState
  segmentPath: FlightSegmentPath
  debugNameContext: string
  renderTree: RouteTree<CacheNode>
  params: Params
  url: string
  isActive: boolean
}) {
  const parentNavPromises =
    process.env.NODE_ENV !== 'production'
      ? // eslint-disable-next-line react-hooks/rules-of-hooks
        useContext(NavigationPromisesContext)
      : null

  const { rsc: rawRsc, prefetchRsc } = renderTree.data
  const rsc: any = useDeferredValue(rawRsc, prefetchRsc ?? rawRsc)
  const resolvedRsc: React.ReactNode = isDeferredRsc(rsc) ? use(rsc) : rsc
  if (resolvedRsc === null) {
    use(unresolvedThenable) as never
  }

  // In dev, we create a NavigationPromisesContext containing the instrumented promises that provide
  // `useSelectedLayoutSegment` and `useSelectedLayoutSegments`.
  // Promises are cached outside of render to survive suspense retries.
  let navigationPromises: NavigationPromises | null = null
  if (process.env.NODE_ENV !== 'production') {
    const { createNestedLayoutNavigationPromises } =
      require('./navigation-devtools') as typeof import('./navigation-devtools')

    navigationPromises = createNestedLayoutNavigationPromises(
      tree,
      parentNavPromises
    )
  }

  let children = resolvedRsc

  if (process.env.NODE_ENV !== 'production' && navigationPromises) {
    children = (
      <NavigationPromisesContext.Provider value={navigationPromises}>
        {resolvedRsc}
      </NavigationPromisesContext.Provider>
    )
  }

  children = (
    // The layout router context narrows down tree and childNodes at each level.
    <LayoutRouterContext.Provider
      value={{
        parentTree: tree,
        parentRenderTree: renderTree,
        parentSegmentPath: segmentPath,
        parentParams: params,
        // This is always set to null as we enter a child segment. It's
        // populated by LoadingBoundaryProvider the next time we reach a
        // loading boundary.
        parentLoadingData: null,
        debugNameContext: debugNameContext,

        // TODO-APP: overriding of url for parallel routes
        url: url,
        isActive: isActive,
      }}
    >
      {children}
    </LayoutRouterContext.Provider>
  )

  return children
}

export function LoadingBoundaryProvider({
  loading,
  children,
}: {
  loading: LoadingModuleData
  children: React.ReactNode
}) {
  // Provides the data needed to render a loading.tsx boundary, via context.
  //
  // loading.tsx creates a Suspense boundary around each of a layout's child
  // slots. (Might be bit confusing to think about the data flow, but: if
  // loading.tsx and layout.tsx are in the same directory, they are assigned
  // to the same render tree.)
  //
  // This provider component does not render the Suspense boundary directly;
  // that's handled by LoadingBoundary.
  //
  // TODO: For simplicity, we should combine this provider with LoadingBoundary
  // and render the Suspense boundary directly. The only real benefit of doing
  // it separately is so that when there are multiple parallel routes, we only
  // send the boundary data once, rather than once per child. But that's a
  // negligible benefit and can be achieved via caching instead.
  const parentContext = use(LayoutRouterContext)
  if (parentContext === null) {
    return children
  }
  // All values except for parentLoadingData are the same as the parent context.
  return (
    <LayoutRouterContext.Provider
      value={{ ...parentContext, parentLoadingData: loading }}
    >
      {children}
    </LayoutRouterContext.Provider>
  )
}

/**
 * OuterLayoutRouter handles the current segment as well as <Offscreen> rendering of other segments.
 * It can be rendered next to each other with a different `parallelRouterKey`, allowing for Parallel routes.
 */
export default function OuterLayoutRouter({
  parallelRouterKey,
  error,
  errorStyles,
  errorScripts,
  templateStyles,
  templateScripts,
  template,
  notFound,
  forbidden,
  unauthorized,
  segmentViewBoundaries,
}: {
  parallelRouterKey: string
  error: ErrorComponent | undefined
  errorStyles: React.ReactNode | undefined
  errorScripts: React.ReactNode | undefined
  templateStyles: React.ReactNode | undefined
  templateScripts: React.ReactNode | undefined
  template: React.ReactNode
  notFound: React.ReactNode | undefined
  forbidden: React.ReactNode | undefined
  unauthorized: React.ReactNode | undefined
  segmentViewBoundaries?: React.ReactNode
}) {
  const context = useContext(LayoutRouterContext)
  if (!context) {
    throw new Error(
      process.env.NODE_ENV !== 'production'
        ? 'invariant expected layout router to be mounted'
        : ''
    )
  }

  const {
    parentTree,
    parentRenderTree,
    parentSegmentPath,
    parentParams,
    parentLoadingData,
    url,
    isActive,
    debugNameContext,
  } = context

  // Get the render tree for this segment by reading it from the parent segment's
  // child map.
  const parentTreeSegment = parentTree[0]
  const segmentPath =
    parentSegmentPath === null
      ? // TODO: The root segment value is currently omitted from the segment
        // path. This has led to a bunch of special cases scattered throughout
        // the code. We should clean this up.
        [parallelRouterKey]
      : parentSegmentPath.concat([parentTreeSegment, parallelRouterKey])

  // The "state" key of a segment is the one passed to React. In the browser it
  // represents the identity of the UI tree. Whenever the state key changes,
  // the tree is recreated and the state is reset. In the App Router model,
  // search params do not cause state to be lost, so two segments with the same
  // segment path but different search params should have the same state key.
  // On the server, the key describes the segment's structure instead, so it
  // stays the same when unknown params become known during HTML resume.
  //
  // Whether the data can be reused is tracked separately, by the segment
  // cache's vary paths.
  const activeTree = parentTree[1][parallelRouterKey]
  const activeRenderTree = parentRenderTree.slots?.get(parallelRouterKey)
  if (activeTree === undefined || activeRenderTree === undefined) {
    // Could not find a matching segment. The client tree is inconsistent with
    // the server tree. Suspend indefinitely; the router will have already
    // detected the inconsistency when handling the server response, and
    // triggered a refresh of the page to recover.
    use(unresolvedThenable) as never
  }

  let maybeValidationBoundaryId: string | null = null
  if (typeof window === 'undefined' && process.env.__NEXT_CACHE_COMPONENTS) {
    maybeValidationBoundaryId = use(InstantValidationBoundaryContext)
  }

  const activeSegment = activeTree[0]
  const activeStateKey = createSegmentKey(activeSegment)

  // At each level of the route tree, not only do we render the currently
  // active segment — we also render the last N segments that were active at
  // this level inside a hidden <Activity> boundary, to preserve their state
  // if or when the user navigates to them again.
  //
  // bfcacheEntry is a linked list of FlightRouterStates.
  let bfcacheEntry: RouterBFCacheEntry | null = useRouterBFCache(
    activeTree,
    activeRenderTree!,
    activeStateKey
  )
  let children: Array<React.ReactNode> = []
  do {
    const tree = bfcacheEntry.tree
    const renderTree = bfcacheEntry.renderTree
    const stateKey = bfcacheEntry.stateKey
    const segment = tree[0]
    /*
    - Error boundary
      - Only renders error boundary if error component is provided.
      - Rendered for each segment to ensure they have their own error state.
      - When gracefully degrade for bots, skip rendering error boundary.
    - Loading boundary
      - Only renders suspense boundary if loading components is provided.
      - Rendered for each segment to ensure they have their own loading state.
      - Passed to the router during rendering to ensure it can be immediately rendered when suspending on a Flight fetch.
  */

    let segmentBoundaryTriggerNode: React.ReactNode = null
    let segmentViewStateNode: React.ReactNode = null
    if (process.env.NODE_ENV !== 'production') {
      const { SegmentBoundaryTriggerNode, SegmentViewStateNode } =
        require('../../next-devtools/userspace/app/segment-explorer-node') as typeof import('../../next-devtools/userspace/app/segment-explorer-node')

      const pagePrefix = normalizeAppPath(url)
      segmentViewStateNode = (
        <SegmentViewStateNode key={pagePrefix} page={pagePrefix} />
      )

      segmentBoundaryTriggerNode = (
        <>
          <SegmentBoundaryTriggerNode />
        </>
      )
    }

    let params = parentParams
    if (Array.isArray(segment)) {
      const [paramName, paramCacheKey, paramType] = segment
      const paramValue =
        paramType === 'c' || paramType === 'oc'
          ? paramCacheKey.split('/')
          : paramCacheKey
      params = {
        ...parentParams,
        [paramName]: paramValue,
      }
    }

    const debugName =
      process.env.NODE_ENV !== 'production'
        ? getBoundaryDebugNameFromSegment(segment)
        : undefined
    // `debugNameContext` represents the nearest non-"virtual" parent segment.
    // `getBoundaryDebugNameFromSegment` returns undefined for virtual segments.
    // So if `debugName` is undefined, the context is passed through unchanged.
    const childDebugNameContext =
      process.env.NODE_ENV !== 'production'
        ? (debugName ?? debugNameContext)
        : ''

    // In practical terms, clicking this name in the Suspense DevTools
    // should select the child slots of that layout.
    //
    // So the name we apply to the Activity boundary is actually based on
    // the nearest parent segments.
    //
    // We skip over "virtual" parents, i.e. ones inserted by Next.js that
    // don't correspond to application-defined code.
    const debugNameToDisplay =
      process.env.NODE_ENV !== 'production' && debugName !== undefined
        ? debugNameContext
        : undefined

    const isEntryActive = stateKey === activeStateKey
    const childIsActive = isActive && isEntryActive
    const innerRouter = (
      <InnerLayoutRouter
        url={url}
        tree={tree}
        params={params}
        renderTree={renderTree}
        segmentPath={segmentPath}
        debugNameContext={childDebugNameContext}
        isActive={childIsActive}
      />
    )
    const innerBoundary = (
      <HTTPAccessFallbackBoundary
        notFound={notFound}
        forbidden={forbidden}
        unauthorized={unauthorized}
      >
        <RedirectBoundary isActive={childIsActive}>
          {process.env.NODE_ENV !== 'production' ? (
            <>
              {innerRouter}
              {segmentBoundaryTriggerNode}
            </>
          ) : (
            innerRouter
          )}
        </RedirectBoundary>
      </HTTPAccessFallbackBoundary>
    )

    const errorBoundary = (
      <ErrorBoundary
        errorComponent={error}
        errorStyles={errorStyles}
        errorScripts={errorScripts}
      >
        {/* TODO: The loading module data for a segment is stored on the
            parent, then applied to each of that parent segment's parallel
            route slots. In the simple case where there's only one parallel
            route (the `children` slot), this is no different from if the
            loading module data were stored on the child directly. But I'm
            not sure this actually makes sense when there are multiple
            parallel routes. It's not a huge issue because you always have
            the option to define a narrower loading boundary for a particular
            slot. But this sort of smells like an implementation accident to
            me. */}
        {parentLoadingData !== null ? (
          <Suspense
            name={debugNameToDisplay}
            fallback={
              <>
                {parentLoadingData[1]}
                {parentLoadingData[2]}
                {parentLoadingData[0]}
              </>
            }
          >
            {innerBoundary}
          </Suspense>
        ) : (
          innerBoundary
        )}
      </ErrorBoundary>
    )

    let templateValue = (
      <ScrollHandler renderTree={renderTree}>
        {process.env.NODE_ENV !== 'production' ? (
          <>
            {errorBoundary}
            {segmentViewStateNode}
          </>
        ) : (
          errorBoundary
        )}
      </ScrollHandler>
    )

    if (
      typeof window === 'undefined' &&
      process.env.__NEXT_CACHE_COMPONENTS &&
      typeof maybeValidationBoundaryId === 'string'
    ) {
      templateValue = (
        <RenderValidationBoundaryAtThisLevel id={maybeValidationBoundaryId}>
          {templateValue}
        </RenderValidationBoundaryAtThisLevel>
      )
    }

    let child = (
      <TemplateContext.Provider key={stateKey} value={templateValue}>
        {templateStyles}
        {templateScripts}
        {template}
      </TemplateContext.Provider>
    )

    if (process.env.NODE_ENV !== 'production') {
      const { SegmentStateProvider } =
        require('../../next-devtools/userspace/app/segment-explorer-node') as typeof import('../../next-devtools/userspace/app/segment-explorer-node')

      child = (
        <SegmentStateProvider key={stateKey}>
          {child}
          {segmentViewBoundaries}
        </SegmentStateProvider>
      )
    }

    if (process.env.__NEXT_CACHE_COMPONENTS) {
      child = (
        <Activity
          name={debugNameToDisplay}
          key={stateKey}
          mode={isEntryActive ? 'visible' : 'hidden'}
        >
          {child}
        </Activity>
      )
    }

    children.push(child)

    bfcacheEntry = bfcacheEntry.next
  } while (bfcacheEntry !== null)

  return children
}

function getBoundaryDebugNameFromSegment(segment: Segment): string | undefined {
  if (segment === '/') {
    // Reached the root
    return '/'
  }
  if (typeof segment === 'string') {
    if (isVirtualLayout(segment)) {
      return undefined
    } else {
      return segment + '/'
    }
  }
  const paramCacheKey = segment[1]
  return paramCacheKey + '/'
}

function isVirtualLayout(segment: string): boolean {
  return (
    // This is inserted by the loader. Uses double-underscore convention
    // (like __PAGE__ and __DEFAULT__) to avoid collisions with
    // user-defined route groups.
    segment === '(__SLOT__)'
  )
}
