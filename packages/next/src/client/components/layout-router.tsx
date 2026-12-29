'use client'

import type { RouteTree } from './segment-cache/cache'

import type { CacheNode } from '../../shared/lib/app-router-types'
import type { LoadingModuleData } from '../../shared/lib/app-router-types'
import type {
  DynamicParamTypesShort,
  FlightRouterState,
  FlightSegmentPath,
  Segment,
} from '../../shared/lib/app-router-types'
import type { ErrorComponent } from './error-boundary'
import type { ScrollHandlerRef } from './router-reducer/router-reducer-types'

import React, {
  Activity,
  Fragment,
  useContext,
  use,
  Suspense,
  useDeferredValue,
  useLayoutEffect,
  useMemo,
  type FragmentInstance,
  type JSX,
  type ActivityProps,
} from 'react'
import {
  LayoutRouterContext,
  GlobalLayoutRouterContext,
  IsRouteActiveContext,
  RouteActivationIdContext,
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
import { createRouterCacheKey } from './router-reducer/create-router-cache-key'
import {
  useRouterBFCache,
  type RouterBFCacheEntry,
  type RouterNavigationState,
} from './bfcache-state-manager'
import { normalizeAppPath } from '../../shared/lib/router/utils/app-paths'
import {
  NavigationPromisesContext,
  PathnameContext,
  PathParamsContext,
  SearchParamsContext,
  type NavigationPromises,
} from '../../shared/lib/hooks-client-context.shared-runtime'
import { getParamValueFromCacheKey } from '../route-params'
import type { Params } from '../../server/request/params'
import { isDeferredRsc } from './render-tree'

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
  const scrollPaddingTop = getComputedStyle(htmlElement).scrollPaddingTop
  const value = Number.parseFloat(scrollPaddingTop)

  if (!Number.isFinite(value) || value < 0) {
    return 0
  }

  if (scrollPaddingTop.endsWith('px')) {
    return value
  }

  if (scrollPaddingTop.endsWith('%')) {
    return (value / 100) * viewportHeight
  }

  return 0
}

/**
 * Check where the top corner of the HTMLElement is relative to the usable
 * viewport.
 *
 * Scroll padding is resolved lazily so an empty Fragment does not trigger a
 * computed style read. The caller caches the value for the second check.
 */
function getScrollTargetState(
  instance: HTMLElement | FragmentInstance,
  viewportHeight: number,
  getScrollPaddingTop: () => number
): ScrollTargetState {
  const rects = instance.getClientRects()
  if (rects.length === 0) {
    return ScrollTargetState.NoClientRects
  }
  let elementTop = Number.POSITIVE_INFINITY
  for (let i = 0; i < rects.length; i++) {
    const rect = rects[i]
    if (rect.top < elementTop) {
      elementTop = rect.top
    }
  }
  return elementTop >= getScrollPaddingTop() && elementTop <= viewportHeight
    ? ScrollTargetState.InViewport
    : ScrollTargetState.OutOfViewport
}

function isRenderedHashTarget(el: Element): boolean {
  // Under Cache Components, an outgoing segment kept in a hidden <Activity>
  // has `display: none !important` applied by React. Prefer `checkVisibility()`
  // when available so empty inline anchors (`<a id="section" />`) still match
  // while `display: none` subtrees are skipped; fall back to `getClientRects()`
  // otherwise.
  if (typeof el.checkVisibility === 'function') {
    return el.checkVisibility()
  }
  return el.getClientRects().length > 0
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
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      const matches = document.querySelectorAll(`#${CSS.escape(hashFragment)}`)
      for (let i = 0; i < matches.length; i++) {
        const match = matches[i]
        if (isRenderedHashTarget(match)) {
          return match
        }
      }
    }
  }

  // If the hash fragment is a name, scroll to the first rendered element with
  // that name.
  const byName = document.getElementsByName(hashFragment)
  for (let i = 0; i < byName.length; i++) {
    const match = byName[i]
    if (isRenderedHashTarget(match)) {
      return match
    }
  }

  return null
}
interface ScrollHandlerProps {
  scrollRef: ScrollHandlerRef
  children: React.ReactNode
  renderTree: RouteTree<CacheNode>
}

/**
 * Uses Fragment refs for scrolling.
 * Does not focus the first host descendant.
 */
function InnerScrollHandler(props: ScrollHandlerProps) {
  const childrenRef = React.useRef<FragmentInstance>(null)

  useLayoutEffect(
    () => {
      const { scrollRef: scrollHandlerRef, renderTree } = props

      const scrollRef = scrollHandlerRef.forceScroll
        ? scrollHandlerRef.scrollRef
        : renderTree.data.scrollRef
      if (scrollRef === null) return

      // A navigation has two scroll intents, both tracked on the shared
      // `ScrollRef`: scrolling the new route into view (`current`), and
      // scrolling to the hash target (`hashFragment`). Usually both are
      // handled at once. But if the hash target is inside a segment that
      // hasn't mounted yet (e.g. a page suspended inside a loading
      // boundary), an ancestor scrolls the route into view first, and the
      // hash stays pending on the shared ref until its target mounts.
      const hashFragment = scrollRef.hashFragment
      const isRouteScrollPending = scrollRef.current
      if (!isRouteScrollPending && !hashFragment) return

      if (hashFragment) {
        const hashTarget = getHashFragmentDomNode(hashFragment)
        if (hashTarget !== null) {
          disableSmoothScrollDuringRouteTransition(
            () => {
              hashTarget.scrollIntoView()
            },
            {
              dontForceLayout: true,
              onlyHashChange: scrollHandlerRef.onlyHashChange,
            }
          )
          scrollRef.current = false
          scrollRef.hashFragment = null
          scrollHandlerRef.onlyHashChange = false
          return
        }

        const isLeafSegment = renderTree.slots === null
        if (isLeafSegment) {
          // No rendered hash target was found at the leaf segment. Drop the
          // scroll intent rather than falling back to the route Fragment.
          // TODO: When `loading.tsx` is a sibling of `page.tsx`, this handler
          // wraps that LoadingBoundary, so it can run while the page is still
          // suspended and drop a hash target that hasn't mounted yet.
          scrollRef.current = false
          scrollRef.hashFragment = null
          scrollHandlerRef.onlyHashChange = false
          return
        }

        // The hash target may be inside a descendant that hasn't mounted
        // yet. Scroll the route into view as if there were no hash, and
        // leave the hash pending on the shared ref until a descendant mounts
        // it (even if the user scrolls the fallback in the meantime).
        if (!isRouteScrollPending) return
      }

      const instance = childrenRef.current

      // If there is no DOM node this layout-router level is skipped. It'll be handled higher-up in the tree.
      if (instance === null) {
        return
      }

      let didHandleScroll = false

      disableSmoothScrollDuringRouteTransition(
        () => {
          const htmlElement = document.documentElement
          let viewportHeight: number | null = null
          let initialTargetState: ScrollTargetState | null = null
          let scrollPaddingTop: number | null = null
          const getScrollPaddingTop = () => {
            if (scrollPaddingTop === null) {
              // Reuse the style and layout update from the geometry read.
              scrollPaddingTop = getScrollPaddingTopInPixels(
                htmlElement,
                viewportHeight!
              )
            }
            return scrollPaddingTop
          }

          // Store the current viewport height because reading `clientHeight` causes a reflow,
          // and it won't change during this function.
          viewportHeight = htmlElement.clientHeight
          initialTargetState = getScrollTargetState(
            instance,
            viewportHeight,
            getScrollPaddingTop
          )

          // An empty Fragment is not a scroll target. In particular, avoid
          // React's sibling fallback and leave the scroll signal available
          // for another changed segment.
          if (initialTargetState === ScrollTargetState.NoClientRects) {
            return
          }

          didHandleScroll = true

          // Mark as scrolled so no other segment scrolls for this navigation.
          scrollRef.current = false

          // This handler intentionally leaves focus untouched; resetting focus on
          // navigation is deferred.

          // If the element's top edge is already in the viewport, exit early.
          if (initialTargetState === ScrollTargetState.InViewport) {
            return
          }

          // Otherwise, try scrolling go the top of the document to be backward compatible with pages
          // scrollIntoView() called on `<html/>` element scrolls horizontally on chrome and firefox (that shouldn't happen)
          // We could use it to scroll horizontally following RTL but that also seems to be broken - it will always scroll left
          // scrollLeft = 0 also seems to ignore RTL and manually checking for RTL is too much hassle so we will scroll just vertically
          htmlElement.scrollTop = 0

          // Scroll to domNode if domNode is not in viewport when scrolled to top of document
          if (
            getScrollTargetState(
              instance,
              viewportHeight!,
              getScrollPaddingTop
            ) === ScrollTargetState.OutOfViewport
          ) {
            // Scroll into view doesn't scroll horizontally by default when not needed
            instance.scrollIntoView()
          }
        },
        {
          // We will force layout by querying domNode position
          dontForceLayout: true,
          onlyHashChange: scrollHandlerRef.onlyHashChange,
        }
      )

      if (!didHandleScroll || hashFragment) {
        // Either nothing scrolled, or a hash is still pending; leave the
        // hash state for whichever segment handles it.
        return
      }

      // Mutate after scrolling so that it can be read by `disableSmoothScrollDuringRouteTransition`
      scrollHandlerRef.onlyHashChange = false
    },
    // Used to run on every commit. We may be able to be smarter about this
    // but be prepared for lots of manual testing.
    undefined
  )

  return <Fragment ref={childrenRef}>{props.children}</Fragment>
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
    throw new Error('invariant global layout router not mounted')
  }

  return (
    <InnerScrollHandler scrollRef={context.scrollRef} renderTree={renderTree}>
      {children}
    </InnerScrollHandler>
  )
}

/**
 * InnerLayoutRouter handles rendering the provided segment based on the cache.
 */
function InnerLayoutRouter({
  tree,
  segmentPath,
  debugNameContext,
  renderTree,
  parentParams,
  url,
}: {
  tree: FlightRouterState
  segmentPath: FlightSegmentPath
  debugNameContext: string
  renderTree: RouteTree<CacheNode>
  parentParams: Params
  url: string
}) {
  const context = useContext(GlobalLayoutRouterContext)
  const parentNavPromises = useContext(NavigationPromisesContext)

  if (!context) {
    throw new Error('invariant global layout router not mounted')
  }

  // If this segment contains a route param, add it to the params of the parent
  // segments. The result represents the set of params that the layout/page
  // components are permitted to access below this point.
  const segment = tree[0]
  let paramName: string | null = null
  let paramCacheKey: string | null = null
  let paramType: DynamicParamTypesShort | null = null
  if (Array.isArray(segment)) {
    paramName = segment[0]
    paramCacheKey = segment[1]
    paramType = segment[2]
  }
  const params = useMemo(() => {
    if (paramName !== null && paramCacheKey !== null && paramType !== null) {
      const paramValue = getParamValueFromCacheKey(paramCacheKey, paramType)
      if (paramValue !== null) {
        return {
          ...parentParams,
          [paramName]: paramValue,
        }
      }
    }
    return parentParams
  }, [parentParams, paramName, paramCacheKey, paramType])

  // The layout router context narrows down tree and childNodes at each level.
  //
  // The value only changes when one of its fields does. A hidden segment keeps
  // all of them, so the components that read this context in a hidden route
  // don't re-render when the active route changes. That includes the ones
  // that call useRouter(), useSelectedLayoutSegment() or
  // useSelectedLayoutSegments().
  const layoutRouterContext = useMemo(
    () => ({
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
    }),
    [tree, renderTree, segmentPath, params, debugNameContext, url]
  )

  // `rsc` represents the renderable node for this segment.

  // If this segment has a `prefetchRsc`, it's the statically prefetched data.
  // We should use that on initial render instead of `rsc`. Then we'll switch
  // to `rsc` when the dynamic response streams in.
  //
  // If no prefetch data is available, then we go straight to rendering `rsc`.
  const resolvedPrefetchRsc =
    renderTree.data.prefetchRsc !== null
      ? renderTree.data.prefetchRsc
      : renderTree.data.rsc

  // We use `useDeferredValue` to handle switching between the prefetched and
  // final values. The second argument is returned on initial render, then it
  // re-renders with the first argument.
  const rsc: any = useDeferredValue(renderTree.data.rsc, resolvedPrefetchRsc)

  // `rsc` is either a React node or a promise for a React node, except we
  // special case `null` to represent that this segment's data is missing. If
  // it's a promise, we need to unwrap it so we can determine whether or not the
  // data is missing.
  let resolvedRsc: React.ReactNode
  if (isDeferredRsc(rsc)) {
    const unwrappedRsc = use(rsc)
    if (unwrappedRsc === null) {
      // If the promise was resolved to `null`, it means the data for this
      // segment was not returned by the server. Suspend indefinitely. When this
      // happens, the router is responsible for triggering a new state update to
      // un-suspend this segment.
      use(unresolvedThenable) as never
    }
    resolvedRsc = unwrappedRsc
  } else {
    // This is not a deferred RSC promise. Don't need to unwrap it.
    if (rsc === null) {
      use(unresolvedThenable) as never
    }
    resolvedRsc = rsc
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

  if (navigationPromises) {
    children = (
      <NavigationPromisesContext.Provider value={navigationPromises}>
        {resolvedRsc}
      </NavigationPromisesContext.Provider>
    )
  }

  children = (
    <LayoutRouterContext.Provider value={layoutRouterContext}>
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
  // All values except for parentLoadingData are the same as the parent context.
  // Like the parent context, the value only changes when one of its fields
  // does.
  const context = useMemo(
    () =>
      parentContext === null
        ? null
        : { ...parentContext, parentLoadingData: loading },
    [parentContext, loading]
  )
  if (context === null) {
    return children
  }
  return (
    <LayoutRouterContext.Provider value={context}>
      {children}
    </LayoutRouterContext.Provider>
  )
}

/**
 * Renders suspense boundary with the provided "loading" property as the fallback.
 * If no loading property is provided it renders the children without a suspense boundary.
 */
function LoadingBoundary({
  name,
  loading,
  children,
}: {
  name: ActivityProps['name']
  loading: LoadingModuleData | null
  children: React.ReactNode
}): JSX.Element {
  // TODO: For LoadingBoundary, and the other built-in boundary types, don't
  // wrap in an extra function component if no user-defined boundary is
  // provided. In other words, inline this conditional wrapping logic into
  // the parent component. More efficient and keeps unnecessary junk out of
  // the component stack.
  if (loading !== null) {
    const loadingRsc = loading[0]
    const loadingStyles = loading[1]
    const loadingScripts = loading[2]
    return (
      <Suspense
        name={name}
        fallback={
          <>
            {loadingStyles}
            {loadingScripts}
            {loadingRsc}
          </>
        }
      >
        {children}
      </Suspense>
    )
  }

  return <>{children}</>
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
    throw new Error('invariant expected layout router to be mounted')
  }

  const {
    parentTree,
    parentRenderTree,
    parentSegmentPath,
    parentParams,
    parentLoadingData,
    url,
    debugNameContext,
  } = context

  // Whether the segment this router is rendered in is currently shown.
  const isActive = useContext(IsRouteActiveContext)
  const activationId = useContext(RouteActivationIdContext)

  // Get the render tree for this segment by reading it from the parent segment's
  // child map.
  const parentTreeSegment = parentTree[0]
  // The segment is compared by its value, so that the path stays the same when
  // the router creates a new tree with the same segments.
  const parentTreeSegmentKey = createRouterCacheKey(parentTreeSegment)
  const segmentPath = useMemo(
    () =>
      parentSegmentPath === null
        ? // TODO: The root segment value is currently omitted from the segment
          // path. This has led to a bunch of special cases scattered throughout
          // the code. We should clean this up.
          [parallelRouterKey]
        : parentSegmentPath.concat([parentTreeSegment, parallelRouterKey]),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- parentTreeSegment is represented by its key
    [parentSegmentPath, parentTreeSegmentKey, parallelRouterKey]
  )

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

  // The values useParams(), usePathname() and useSearchParams() currently
  // read at this level. Each entry stores them while active, so inactive
  // entries can keep providing the values they were hidden with. See
  // RouterNavigationState.
  //
  // This is only needed in the browser. A server render has a single, active
  // entry, which reads the values the root providers in AppRouter supply.
  let activeNavigationState: RouterNavigationState | null = null
  if (process.env.__NEXT_CACHE_COMPONENTS && typeof window !== 'undefined') {
    activeNavigationState = {
      url,
      params: use(PathParamsContext),
      pathname: use(PathnameContext),
      searchParams: use(SearchParamsContext),
      navigationPromises:
        process.env.NODE_ENV !== 'production'
          ? use(NavigationPromisesContext)
          : null,
    }
  }

  // At each level of the route tree, not only do we render the currently
  // active segment — we also render the last N segments that were active at
  // this level inside a hidden <Activity> boundary, to preserve their state
  // if or when the user navigates to them again.
  //
  // bfcacheEntry is a linked list of FlightRouterStates.
  let bfcacheEntry: RouterBFCacheEntry | null = useRouterBFCache(
    activeTree,
    activeRenderTree!,
    activeStateKey,
    activeNavigationState
  )
  let children: Array<React.ReactNode> = []
  do {
    const tree = bfcacheEntry.tree
    const renderTree = bfcacheEntry.renderTree
    const stateKey = bfcacheEntry.stateKey
    const navigationState = bfcacheEntry.navigationState
    const segment = tree[0]
    // An inactive entry keeps the URL it was hidden with.
    const entryUrl = navigationState !== null ? navigationState.url : url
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

      const pagePrefix = normalizeAppPath(entryUrl)
      segmentViewStateNode = (
        <SegmentViewStateNode key={pagePrefix} page={pagePrefix} />
      )

      segmentBoundaryTriggerNode = (
        <>
          <SegmentBoundaryTriggerNode />
        </>
      )
    }

    const debugName = getBoundaryDebugNameFromSegment(segment)
    // `debugNameContext` represents the nearest non-"virtual" parent segment.
    // `getBoundaryDebugNameFromSegment` returns undefined for virtual segments.
    // So if `debugName` is undefined, the context is passed through unchanged.
    const childDebugNameContext = debugName ?? debugNameContext

    // In practical terms, clicking this name in the Suspense DevTools
    // should select the child slots of that layout.
    //
    // So the name we apply to the Activity boundary is actually based on
    // the nearest parent segments.
    //
    // We skip over "virtual" parents, i.e. ones inserted by Next.js that
    // don't correspond to application-defined code.
    const isVirtual = debugName === undefined
    const debugNameToDisplay = isVirtual ? undefined : debugNameContext

    // Whether this entry is the one currently shown, at this level and at
    // every level above it.
    const isEntryActive = isActive && stateKey === activeStateKey

    // Changes when this entry is shown again after it was hidden, at this
    // level or at any level above it. The boundaries reset when it changes.
    const entryActivationId = activationId + bfcacheEntry.activations

    let templateValue = (
      <ScrollHandler renderTree={renderTree}>
        <ErrorBoundary
          errorComponent={error}
          errorStyles={errorStyles}
          errorScripts={errorScripts}
          activationId={entryActivationId}
        >
          <LoadingBoundary
            name={debugNameToDisplay}
            // TODO: The loading module data for a segment is stored on the
            // parent, then applied to each of that parent segment's
            // parallel route slots. In the simple case where there's only
            // one parallel route (the `children` slot), this is no
            // different from if the loading module data were stored on the
            // child directly. But I'm not sure this actually makes sense
            // when there are multiple parallel routes. It's not a huge
            // issue because you always have the option to define a narrower
            // loading boundary for a particular slot. But this sort of
            // smells like an implementation accident to me.
            loading={parentLoadingData}
          >
            <HTTPAccessFallbackBoundary
              notFound={notFound}
              forbidden={forbidden}
              unauthorized={unauthorized}
              activationId={entryActivationId}
            >
              <RedirectBoundary
                isActive={isActive && stateKey === activeStateKey}
              >
                <InnerLayoutRouter
                  url={entryUrl}
                  tree={tree}
                  parentParams={parentParams}
                  renderTree={renderTree}
                  segmentPath={segmentPath}
                  debugNameContext={childDebugNameContext}
                />
                {segmentBoundaryTriggerNode}
              </RedirectBoundary>
            </HTTPAccessFallbackBoundary>
          </LoadingBoundary>
        </ErrorBoundary>
        {segmentViewStateNode}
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
      // Provide the entry's navigation state to its subtree. There is none on
      // the server, where the root providers in AppRouter already supply the
      // values of the single, active entry.
      if (navigationState !== null) {
        if (process.env.NODE_ENV !== 'production') {
          child = (
            <NavigationPromisesContext.Provider
              value={navigationState.navigationPromises}
            >
              {child}
            </NavigationPromisesContext.Provider>
          )
        }
        child = (
          <IsRouteActiveContext.Provider value={isEntryActive}>
            <RouteActivationIdContext.Provider value={entryActivationId}>
              <PathParamsContext.Provider value={navigationState.params}>
                <PathnameContext.Provider value={navigationState.pathname}>
                  <SearchParamsContext.Provider
                    value={navigationState.searchParams}
                  >
                    {child}
                  </SearchParamsContext.Provider>
                </PathnameContext.Provider>
              </PathParamsContext.Provider>
            </RouteActivationIdContext.Provider>
          </IsRouteActiveContext.Provider>
        )
      }
      child = (
        <Activity
          name={debugNameToDisplay}
          key={stateKey}
          mode={stateKey === activeStateKey ? 'visible' : 'hidden'}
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
