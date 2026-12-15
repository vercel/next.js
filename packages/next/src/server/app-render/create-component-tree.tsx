import type { ComponentType } from 'react'
import {
  propagateSubtreeBits,
  type LoadingModuleData,
  type PrefetchHints,
} from '../../shared/lib/app-router-types'
import type {
  FullTransportNode,
  PartialTransportNode,
  TransportSegment,
} from '../../shared/lib/rsc-transport'
import { segmentToTransportSegment } from '../../shared/lib/rsc-transport'
import {
  computeSegmentPrefetchHints,
  createTransportTreeFromLoaderTree,
} from './create-transport-tree-from-loader-tree'
import type { PreloadCallbacks } from './types'
import {
  isClientReference,
  isUseCacheFunction,
} from '../../lib/client-and-server-references'
import { getLayoutOrPageModule } from '../lib/app-dir-module'
import type { LoaderTree } from '../lib/app-dir-module'
import type {
  GoLayoutNode,
  GoLayoutResponse,
} from '../lib/native-layout.external'
import { interopDefault } from './interop-default'
import { parseLoaderTree } from '../../shared/lib/router/utils/parse-loader-tree'
import { normalizeAppPath } from '../../shared/lib/router/utils/app-paths'
import type { AppRenderContext, GetDynamicParamFromSegment } from './app-render'
import { createComponentStylesAndScripts } from './create-component-styles-and-scripts'
import { getLayerAssets } from './get-layer-assets'
import { hasLoadingComponentInTree } from './has-loading-component-in-tree'
import { validateRevalidate } from '../lib/patch-fetch'
import { PARALLEL_ROUTE_DEFAULT_PATH } from '../../client/components/builtin/default'
import { getTracer } from '../lib/trace/tracer'
import { NextNodeServerSpan } from '../lib/trace/constants'
import { StaticGenBailoutError } from '../../client/components/static-generation-bailout'
import type { Params } from '../request/params'
import {
  workUnitAsyncStorage,
  type WorkUnitStore,
} from './work-unit-async-storage.external'
import { InvariantError } from '../../shared/lib/invariant-error'
import {
  createVaryParamsAccumulator,
  emptyVaryParamsAccumulator,
  type VaryParamsAccumulator,
} from './vary-params'
import type {
  UseCacheLayoutProps,
  UseCachePageProps,
} from '../use-cache/use-cache-wrapper'
import { DEFAULT_SEGMENT_KEY } from '../../shared/lib/segment'
import {
  BOUNDARY_PREFIX,
  BOUNDARY_SUFFIX,
  BUILTIN_PREFIX,
  getConventionPathByType,
  isNextjsBuiltinFilePath,
} from './segment-explorer-path'

type CreateComponentTreeProps = {
  loaderTree: LoaderTree
  parentParams: Params
  parentOptionalCatchAllParamName: string | null
  parentRuntimePrefetchable: false
  rootLayoutIncluded: boolean
  injectedCSS: Set<string>
  injectedJS: Set<string>
  injectedFontPreloadTags: Set<string>
  ctx: AppRenderContext
  missingSlots?: Set<string>
  preloadCallbacks: PreloadCallbacks
  authInterrupts: boolean
  MetadataOutlet: ComponentType<{ tree: LoaderTree }>
  isPrerendering: boolean
  hintTree: PrefetchHints | null
}

/**
 * Use the provided loader tree to create the React Component tree, returned
 * as the response's transport tree: each node carries its segment identity,
 * its prefetch hints, and its render output.
 */
// TODO convert these arguments to non-object form. the entrypoint doesn't need most of them
export function createComponentTree(
  props: CreateComponentTreeProps
): Promise<PartialTransportNode> {
  const workUnitStore = workUnitAsyncStorage.getStore()
  if (!workUnitStore) {
    throw new InvariantError('Missing workUnitStore in createComponentTree')
  }

  return getTracer().trace(
    NextNodeServerSpan.createComponentTree,
    {
      spanName: 'build component tree',
    },
    () => createComponentTreeInternal(props, true, workUnitStore)
  )
}

/**
 * Variant of createComponentTree for full renders — the initial document
 * (and error) payloads, which are never prefetches. No subtree is cut at a
 * loading boundary, so every node carries its render output, which is what
 * FullTransportNode requires. TypeScript can't see through that invariant,
 * hence the cast.
 */
export function createFullComponentTree(
  props: CreateComponentTreeProps
): Promise<FullTransportNode> {
  return createComponentTree(props) as Promise<FullTransportNode>
}

function errorMissingDefaultExport(
  pagePath: string,
  convention: string
): never {
  const normalizedPagePath = pagePath === '/' ? '' : pagePath
  throw new Error(
    `The default export is not a React Component in "${normalizedPagePath}/${convention}"`
  )
}

const cacheNodeKey = 'c'

async function createComponentTreeInternal(
  {
    loaderTree: tree,
    parentParams,
    parentOptionalCatchAllParamName,
    rootLayoutIncluded,
    injectedCSS,
    injectedJS,
    injectedFontPreloadTags,
    ctx,
    missingSlots,
    preloadCallbacks,
    authInterrupts,
    MetadataOutlet,
    isPrerendering,
    hintTree,
    parallelRouteKey: slotKey,
  }: {
    loaderTree: LoaderTree
    parentParams: Params
    parentOptionalCatchAllParamName: string | null
    rootLayoutIncluded: boolean
    injectedCSS: Set<string>
    injectedJS: Set<string>
    injectedFontPreloadTags: Set<string>
    ctx: AppRenderContext
    missingSlots?: Set<string>
    preloadCallbacks: PreloadCallbacks
    authInterrupts: boolean
    MetadataOutlet: ComponentType<{ tree: LoaderTree }> | null
    isPrerendering: boolean
    hintTree: PrefetchHints | null
    parallelRouteKey?: string
  },
  isRoot: boolean,
  workUnitStore: WorkUnitStore
): Promise<PartialTransportNode> {
  const {
    renderOpts: { nextConfigOutput, experimental, cacheComponents },
    workStore,
    componentMod: {
      createElement,
      Fragment,
      Suspense,
      SegmentViewNode,
      HTTPAccessFallbackBoundary,
      LayoutRouter,
      RenderFromTemplateContext,
      ClientPageRoot,
      ClientSegmentRoot,
      createServerSearchParamsForServerPage,
      createPrerenderSearchParamsForClientPage,
      createServerParamsForServerSegment,
      createPrerenderParamsForClientSegment,
      serverHooks: { DynamicServerError },
    },
    pagePath,
    getDynamicParamFromSegment,
    isPrefetch,
    renderCapabilities,
    query,
  } = ctx

  const { isPossiblyPartialResponse } = renderCapabilities

  const { page, conventionPath, segment, modules, parallelRoutes } =
    parseLoaderTree(tree)

  const prefetchInliningEnabled = Boolean(experimental.prefetchInlining)
  const partialPrefetching = Boolean(ctx.renderOpts.partialPrefetching)

  const {
    layout,
    template,
    error,
    loading,
    'not-found': notFound,
    forbidden,
    unauthorized,
  } = modules

  const injectedCSSWithCurrentLayout = new Set(injectedCSS)
  const injectedJSWithCurrentLayout = new Set(injectedJS)
  const injectedFontPreloadTagsWithCurrentLayout = new Set(
    injectedFontPreloadTags
  )

  const layerAssets = getLayerAssets({
    preloadCallbacks,
    ctx,
    layoutOrPagePath: conventionPath,
    injectedCSS: injectedCSSWithCurrentLayout,
    injectedJS: injectedJSWithCurrentLayout,
    injectedFontPreloadTags: injectedFontPreloadTagsWithCurrentLayout,
  })

  const [Template, templateStyles, templateScripts] = template
    ? await createComponentStylesAndScripts({
        ctx,
        filePath: template[1],
        getComponent: template[0],
        injectedCSS: injectedCSSWithCurrentLayout,
        injectedJS: injectedJSWithCurrentLayout,
      })
    : [Fragment]

  const [ErrorComponent, errorStyles, errorScripts] = error
    ? await createComponentStylesAndScripts({
        ctx,
        filePath: error[1],
        getComponent: error[0],
        injectedCSS: injectedCSSWithCurrentLayout,
        injectedJS: injectedJSWithCurrentLayout,
      })
    : []

  const [Loading, loadingStyles, loadingScripts] = loading
    ? await createComponentStylesAndScripts({
        ctx,
        filePath: loading[1],
        getComponent: loading[0],
        injectedCSS: injectedCSSWithCurrentLayout,
        injectedJS: injectedJSWithCurrentLayout,
      })
    : []

  const isLayout = typeof layout !== 'undefined'
  // A root `layout.go` arrives in the loader tree as a stub module (see
  // `base_loader_tree.rs`); its tuple path is the detection signal. The Go
  // worker renders the segment instead of the stub component.
  const isGoLayout =
    isLayout &&
    // Only the root layout may be Go; discovery enforces this, and the
    // guard keeps a stray nested layout.go from reaching the worker.
    !rootLayoutIncluded &&
    typeof layout?.[1] === 'string' &&
    (layout[1] as string).endsWith('.go')
  const isPage = typeof page !== 'undefined'
  // A `page.go` arrives like `layout.go`: as a stub module whose tuple path
  // ends in `.go`. The Go worker renders the page segment per request.
  const isGoPage =
    isPage &&
    typeof page?.[1] === 'string' &&
    (page[1] as string).endsWith('.go')
  const { mod: layoutOrPageMod, modType } = await getTracer().trace(
    NextNodeServerSpan.getLayoutOrPageModule,
    {
      hideSpan: !(isLayout || isPage),
      spanName: 'resolve segment modules',
      attributes: {
        'next.segment': segment,
      },
    },
    () => getLayoutOrPageModule(tree)
  )

  /**
   * Checks if the current segment is a root layout.
   */
  const rootLayoutAtThisLevel = isLayout && !rootLayoutIncluded
  /**
   * Checks if the current segment or any level above it has a root layout.
   */
  const rootLayoutIncludedAtThisLevelOrAbove =
    rootLayoutIncluded || rootLayoutAtThisLevel

  const [NotFound, notFoundStyles] = notFound
    ? await createComponentStylesAndScripts({
        ctx,
        filePath: notFound[1],
        getComponent: notFound[0],
        injectedCSS: injectedCSSWithCurrentLayout,
        injectedJS: injectedJSWithCurrentLayout,
      })
    : []

  const [Forbidden, forbiddenStyles] =
    authInterrupts && forbidden
      ? await createComponentStylesAndScripts({
          ctx,
          filePath: forbidden[1],
          getComponent: forbidden[0],
          injectedCSS: injectedCSSWithCurrentLayout,
          injectedJS: injectedJSWithCurrentLayout,
        })
      : []

  const [Unauthorized, unauthorizedStyles] =
    authInterrupts && unauthorized
      ? await createComponentStylesAndScripts({
          ctx,
          filePath: unauthorized[1],
          getComponent: unauthorized[0],
          injectedCSS: injectedCSSWithCurrentLayout,
          injectedJS: injectedJSWithCurrentLayout,
        })
      : []

  let dynamic = layoutOrPageMod?.dynamic

  if (nextConfigOutput === 'export') {
    if (!dynamic || dynamic === 'auto') {
      dynamic = 'error'
    } else if (dynamic === 'force-dynamic') {
      // force-dynamic is always incompatible with 'export'. We must interrupt the build
      throw new StaticGenBailoutError(
        `Page with \`dynamic = "force-dynamic"\` couldn't be exported. \`output: "export"\` requires all pages be renderable statically because there is no runtime server to dynamically render routes in this output format. Learn more: https://nextjs.org/docs/app/building-your-application/deploying/static-exports`
      )
    }
  }

  if (typeof dynamic === 'string') {
    // the nested most config wins so we only force-static
    // if it's configured above any parent that configured
    // otherwise
    if (dynamic === 'error') {
      workStore.dynamicShouldError = true
    } else if (dynamic === 'force-dynamic') {
      workStore.forceDynamic = true
      if (isPrerendering) {
        const err = new DynamicServerError(
          `Page with \`dynamic = "force-dynamic"\` won't be rendered statically.`
        )
        workStore.dynamicUsageDescription = err.message
        workStore.dynamicUsageStack = err.stack
        throw err
      }
    } else {
      workStore.dynamicShouldError = false
      workStore.forceStatic = dynamic === 'force-static'
    }
  }

  if (typeof layoutOrPageMod?.fetchCache === 'string') {
    workStore.fetchCache = layoutOrPageMod?.fetchCache
  }

  if (typeof layoutOrPageMod?.revalidate !== 'undefined') {
    validateRevalidate(layoutOrPageMod?.revalidate, workStore.route)
  }

  if (typeof layoutOrPageMod?.revalidate === 'number') {
    const defaultRevalidate = layoutOrPageMod.revalidate as number

    switch (workUnitStore.type) {
      case 'prerender':
      case 'prerender-runtime':
      case 'prerender-legacy':
        if (workUnitStore.revalidate > defaultRevalidate) {
          workUnitStore.revalidate = defaultRevalidate
        }
        break
      case 'request':
        // A request store doesn't have a revalidate property.
        break
      // createComponentTree is not called for these stores:
      case 'cache':
      case 'private-cache':
      case 'prerender-client':
      case 'validation-client':
      case 'unstable-cache':
      case 'build-time-generator':
        break
      default:
        workUnitStore satisfies never
    }

    if (!workStore.forceStatic && isPrerendering && defaultRevalidate === 0) {
      const dynamicUsageDescription = `revalidate: 0 configured ${segment}`
      workStore.dynamicUsageDescription = dynamicUsageDescription

      throw new DynamicServerError(dynamicUsageDescription)
    }
  }

  // Read unstable_dynamicStaleTime from page modules (not layouts) and track it on
  // the store's stale field. This affects the segment cache stale time via
  // the StaleTimeIterable.
  if (
    isPage &&
    typeof layoutOrPageMod?.unstable_dynamicStaleTime === 'number'
  ) {
    const pageStaleTime = layoutOrPageMod.unstable_dynamicStaleTime
    switch (workUnitStore.type) {
      case 'prerender':
      case 'prerender-runtime':
      case 'prerender-legacy':
        if (workUnitStore.stale > pageStaleTime) {
          workUnitStore.stale = pageStaleTime
        }
        break
      case 'request':
        if (
          workUnitStore.stale === undefined ||
          workUnitStore.stale > pageStaleTime
        ) {
          workUnitStore.stale = pageStaleTime
        }
        break
      // createComponentTree is not called for these stores:
      case 'cache':
      case 'private-cache':
      case 'prerender-client':
      case 'validation-client':
      case 'unstable-cache':
      case 'build-time-generator':
        break
      default:
        workUnitStore satisfies never
    }
  }

  const LayoutOrPage: ComponentType<any> | undefined = layoutOrPageMod
    ? interopDefault(layoutOrPageMod)
    : undefined

  /**
   * The React Component to render.
   */
  let MaybeComponent = LayoutOrPage

  if (process.env.NODE_ENV === 'development' || isPrerendering) {
    const { isValidElementType } =
      require('next/dist/compiled/react-is') as typeof import('next/dist/compiled/react-is')
    if (
      typeof MaybeComponent !== 'undefined' &&
      !isValidElementType(MaybeComponent)
    ) {
      errorMissingDefaultExport(pagePath, modType ?? 'page')
    }

    if (
      typeof ErrorComponent !== 'undefined' &&
      !isValidElementType(ErrorComponent)
    ) {
      errorMissingDefaultExport(pagePath, 'error')
    }

    if (typeof Loading !== 'undefined' && !isValidElementType(Loading)) {
      errorMissingDefaultExport(pagePath, 'loading')
    }

    if (typeof NotFound !== 'undefined' && !isValidElementType(NotFound)) {
      errorMissingDefaultExport(pagePath, 'not-found')
    }

    if (typeof Forbidden !== 'undefined' && !isValidElementType(Forbidden)) {
      errorMissingDefaultExport(pagePath, 'forbidden')
    }

    if (
      typeof Unauthorized !== 'undefined' &&
      !isValidElementType(Unauthorized)
    ) {
      errorMissingDefaultExport(pagePath, 'unauthorized')
    }
  }

  // Handle dynamic segment params.
  const segmentParam = getDynamicParamFromSegment(tree)

  // The segment's identity on the wire.
  const transportSegment = segmentToTransportSegment(
    segmentParam ? segmentParam.treeSegment : segment
  )

  // Create object holding the parent params and current params
  let currentParams: Params = parentParams
  if (segmentParam && segmentParam.value !== null) {
    currentParams = {
      ...parentParams,
      [segmentParam.param]: segmentParam.value,
    }
  }

  // Track optional catch-all params with no value (e.g., [[...slug]] at /).
  // These params won't exist as properties on the params object, so vary
  // params tracking needs to use a Proxy to detect access. We propagate this
  // through the tree so that child segments (like __PAGE__) also know about
  // the missing param. In practice, this only gets passed down one level —
  // from the optional catch-all layout segment to the page segment — so it's
  // always very close to the leaf of the tree.
  const optionalCatchAllParamName: string | null =
    segmentParam?.type === 'oc' && segmentParam.value === null
      ? segmentParam.param
      : parentOptionalCatchAllParamName

  // Resolve the segment param
  const isSegmentViewEnabled = !!process.env.__NEXT_DEV_SERVER
  const dir =
    (process.env.NEXT_RUNTIME === 'edge'
      ? process.env.__NEXT_EDGE_PROJECT_DIR
      : ctx.renderOpts.dir) || ''

  const [notFoundElement, notFoundFilePath] =
    await createBoundaryConventionElement({
      ctx,
      conventionName: 'not-found',
      Component: NotFound,
      styles: notFoundStyles,
      tree,
    })

  const [forbiddenElement] = await createBoundaryConventionElement({
    ctx,
    conventionName: 'forbidden',
    Component: Forbidden,
    styles: forbiddenStyles,
    tree,
  })

  const [unauthorizedElement] = await createBoundaryConventionElement({
    ctx,
    conventionName: 'unauthorized',
    Component: Unauthorized,
    styles: unauthorizedStyles,
    tree,
  })

  // TODO: Combine this `map` traversal with the loop below that turns the array
  // into an object.
  const parallelRouteMap = await Promise.all(
    Object.keys(parallelRoutes).map(
      async (
        parallelRouteKey
      ): Promise<[string, React.ReactNode, PartialTransportNode]> => {
        const isChildrenRouteKey = parallelRouteKey === 'children'
        const parallelRoute = parallelRoutes[parallelRouteKey]
        const childHintTree = hintTree?.slots?.[parallelRouteKey] ?? null

        const notFoundComponent = isChildrenRouteKey
          ? notFoundElement
          : undefined

        const forbiddenComponent = isChildrenRouteKey
          ? forbiddenElement
          : undefined

        const unauthorizedComponent = isChildrenRouteKey
          ? unauthorizedElement
          : undefined

        // if we're prefetching and that there's a Loading component, we bail out
        // otherwise we keep rendering for the prefetch.
        // We also want to bail out if there's no Loading component in the tree.
        let childNode: PartialTransportNode

        if (
          // Before PPR, the way instant navigations work in Next.js is we
          // prefetch everything up to the first route segment that defines a
          // loading.tsx boundary. (We do the same if there's no loading
          // boundary in the entire tree, because we don't want to prefetch too
          // much) The rest of the tree is deferred until the actual navigation.
          // It does not take into account whether the data is dynamic — even if
          // the tree is completely static, it will still defer everything
          // inside the loading boundary.
          //
          // This behavior predates PPR and is only relevant if the
          // PPR flag is not enabled.
          isPrefetch &&
          (Loading || !hasLoadingComponentInTree(parallelRoute)) &&
          // The approach with PPR is different — loading.tsx behaves like a
          // regular Suspense boundary and has no special behavior.
          //
          // With PPR, we prefetch as deeply as possible, and only defer when
          // dynamic data is accessed. If so, we only defer the nearest parent
          // Suspense boundary of the dynamic data access, regardless of whether
          // the boundary is defined by loading.tsx or a normal <Suspense>
          // component in userspace.
          //
          // NOTE: In practice this usually means we'll end up prefetching more
          // than we were before PPR, which may or may not be considered a
          // performance regression by some apps. The plan is to address this
          // before General Availability of PPR by introducing granular
          // per-segment fetching, so we can reuse as much of the tree as
          // possible during both prefetches and dynamic navigations. But during
          // the beta period, we should be clear about this trade off in our
          // communications.
          !experimental.isRoutePPREnabled
        ) {
          // Don't render this child. Emit its structure only — no render
          // output on any node — which will trigger a lazy fetch by the
          // client router.
          childNode = await createTransportTreeFromLoaderTree(
            parallelRoute,
            childHintTree,
            prefetchInliningEnabled,
            ctx.missingPrefetchHintPolicy,
            partialPrefetching,
            getDynamicParamFromSegment,
            ctx.renderOpts.notFoundParams,
            rootLayoutIncludedAtThisLevelOrAbove
          )
        } else {
          // Create the child component

          if (process.env.NODE_ENV === 'development' && missingSlots) {
            // When we detect the default fallback (which triggers a 404), we collect the missing slots
            // to provide more helpful debug information during development mode.
            const parsedTree = parseLoaderTree(parallelRoute)
            if (
              parsedTree.conventionPath?.endsWith(PARALLEL_ROUTE_DEFAULT_PATH)
            ) {
              missingSlots.add(parallelRouteKey)
            }
          }

          childNode = await createComponentTreeInternal(
            {
              loaderTree: parallelRoute,
              parentParams: currentParams,
              parentOptionalCatchAllParamName: optionalCatchAllParamName,
              rootLayoutIncluded: rootLayoutIncludedAtThisLevelOrAbove,
              injectedCSS: injectedCSSWithCurrentLayout,
              injectedJS: injectedJSWithCurrentLayout,
              injectedFontPreloadTags: injectedFontPreloadTagsWithCurrentLayout,
              ctx,
              missingSlots,
              preloadCallbacks,
              authInterrupts,
              MetadataOutlet:
                experimental.parallelRouteMetadata || isChildrenRouteKey
                  ? MetadataOutlet
                  : null,
              isPrerendering,
              hintTree: childHintTree,
              // Slot subtrees nest a `children` key above their `__PAGE__`
              // node; only a named slot replaces the inherited one.
              parallelRouteKey:
                parallelRouteKey === 'children' ? slotKey : parallelRouteKey,
            },
            false,
            workUnitStore
          )
        }

        const templateNode = createElement(
          Template,
          null,
          createElement(RenderFromTemplateContext, null)
        )

        const templateFilePath = getConventionPathByType(tree, dir, 'template')
        const errorFilePath = getConventionPathByType(tree, dir, 'error')
        const loadingFilePath = getConventionPathByType(tree, dir, 'loading')
        const globalErrorFilePath = isRoot
          ? getConventionPathByType(tree, dir, 'global-error')
          : undefined

        const wrappedErrorStyles =
          isSegmentViewEnabled && errorFilePath
            ? createElement(
                SegmentViewNode,
                {
                  type: 'error',
                  pagePath: errorFilePath,
                },
                errorStyles
              )
            : errorStyles

        // Add a suffix to avoid conflict with the segment view node representing rendered file.
        // existence: not-found.tsx@boundary
        // rendered: not-found.tsx
        const fileNameSuffix = BOUNDARY_SUFFIX
        const segmentViewBoundaries = isSegmentViewEnabled
          ? createElement(
              Fragment,
              null,
              notFoundFilePath &&
                createElement(SegmentViewNode, {
                  type: `${BOUNDARY_PREFIX}not-found`,
                  pagePath: notFoundFilePath + fileNameSuffix,
                }),
              loadingFilePath &&
                createElement(SegmentViewNode, {
                  type: `${BOUNDARY_PREFIX}loading`,
                  pagePath: loadingFilePath + fileNameSuffix,
                }),
              errorFilePath &&
                createElement(SegmentViewNode, {
                  type: `${BOUNDARY_PREFIX}error`,
                  pagePath: errorFilePath + fileNameSuffix,
                }),
              globalErrorFilePath &&
                createElement(SegmentViewNode, {
                  type: `${BOUNDARY_PREFIX}global-error`,
                  pagePath: isNextjsBuiltinFilePath(globalErrorFilePath)
                    ? `${BUILTIN_PREFIX}global-error.js${fileNameSuffix}`
                    : globalErrorFilePath,
                })
            )
          : null

        return [
          parallelRouteKey,
          createElement(LayoutRouter, {
            parallelRouterKey: parallelRouteKey,
            error: ErrorComponent,
            errorStyles: wrappedErrorStyles,
            errorScripts: errorScripts,
            template:
              isSegmentViewEnabled && templateFilePath
                ? createElement(
                    SegmentViewNode,
                    {
                      type: 'template',
                      pagePath: templateFilePath,
                    },
                    templateNode
                  )
                : templateNode,
            templateStyles: templateStyles,
            templateScripts: templateScripts,
            notFound: notFoundComponent,
            forbidden: forbiddenComponent,
            unauthorized: unauthorizedComponent,
            ...(isSegmentViewEnabled && {
              segmentViewBoundaries,
            }),
          }),
          childNode,
        ]
      }
    )
  )

  // The segment's local prefetch hints, plus the "subtree" bits propagated
  // up from the children in the loop below.
  let prefetchHints = await computeSegmentPrefetchHints(
    tree,
    hintTree,
    prefetchInliningEnabled,
    ctx.missingPrefetchHintPolicy,
    partialPrefetching,
    !rootLayoutIncluded,
    ctx.renderOpts.notFoundParams
  )

  // Convert the parallel route map into an object after all promises have been resolved.
  let parallelRouteProps: { [key: string]: React.ReactNode } = {}
  let parallelRouteNodes: Map<string, PartialTransportNode> | undefined
  for (const parallelRoute of parallelRouteMap) {
    const [parallelRouteKey, parallelRouteProp, childNode] = parallelRoute
    parallelRouteProps[parallelRouteKey] = parallelRouteProp
    if (parallelRouteNodes === undefined) {
      parallelRouteNodes = new Map()
    }
    parallelRouteNodes.set(parallelRouteKey, childNode)
    // Propagate subtree flags from children
    if (childNode.h !== undefined) {
      prefetchHints = propagateSubtreeBits(prefetchHints, childNode.h)
    }
  }

  let loadingElement = Loading
    ? createElement(Loading, {
        key: 'l',
      })
    : null
  const loadingFilePath = getConventionPathByType(tree, dir, 'loading')
  if (isSegmentViewEnabled && loadingElement) {
    if (loadingFilePath) {
      loadingElement = createElement(
        SegmentViewNode,
        {
          key: cacheNodeKey + '-loading',
          type: 'loading',
          pagePath: loadingFilePath,
        },
        loadingElement
      )
    }
  }

  const loadingData: LoadingModuleData = loadingElement
    ? [loadingElement, loadingStyles, loadingScripts]
    : null

  // When the segment does not have a layout or page we still have to add the layout router to ensure the path holds the loading component
  if (!MaybeComponent) {
    return createTransportNode(
      ctx,
      transportSegment,
      prefetchHints,
      createElement(
        Fragment,
        {
          key: cacheNodeKey,
        },
        layerAssets,
        parallelRouteProps.children
      ),
      parallelRouteNodes,
      loadingData,
      isPossiblyPartialResponse,

      // No user-provided component, so no params will be accessed. Use the
      // pre-resolved empty tracker.
      emptyVaryParamsAccumulator
    )
  }

  const Component = MaybeComponent
  const isClientComponent = isClientReference(layoutOrPageMod)

  const varyParamsAccumulator =
    isClientComponent && cacheComponents
      ? // Client components with Cache Components enabled don't receive params
        // from the server, so they have an empty vary params set.
        emptyVaryParamsAccumulator
      : createVaryParamsAccumulator()

  if (
    process.env.NODE_ENV === 'development' &&
    'params' in parallelRouteProps
  ) {
    // @TODO consider making this an error and running the check in build as well
    console.error(
      `"params" is a reserved prop in Layouts and Pages and cannot be used as the name of a parallel route in ${segment}`
    )
  }

  if (isPage) {
    const PageComponent = Component

    // Assign searchParams to props if this is a page
    let pageElement: React.ReactNode
    if (isGoPage) {
      if (process.env.NEXT_RUNTIME === 'edge') {
        throw new InvariantError(
          'page.go is not supported in the Edge Runtime; use page.tsx'
        )
      }
      const { renderGoPage } =
        require('../lib/native-layout.external') as typeof import('../lib/native-layout.external')
      const response: GoLayoutResponse = await renderGoPage(
        ctx.renderOpts.distDir ?? `${dir}/.next`,
        !!process.env.__NEXT_DEV_SERVER,
        goPageDescriptorEntry(pagePath, page?.[1], slotKey),
        {
          method: ctx.requestMethod ?? 'GET',
          url: `${ctx.url.pathname}${ctx.url.search ?? ''}`,
          headers: collectGoRequestHeaders(workUnitStore),
          params: goValues(currentParams, true),
          searchParams: goValues(ctx.query),
          slots: [],
        },
        'renderSignal' in workUnitStore ? workUnitStore.renderSignal : undefined
      )
      applyGoCookies(response, workUnitStore)
      if (response.redirect) {
        const status = response.redirect.status ?? 307
        pageElement = createElement(ThrowGoLayoutControlFlow, {
          digest: `NEXT_REDIRECT;replace;${response.redirect.url};${status};`,
          message: `Redirect (${status}): ${response.redirect.url}`,
          key: cacheNodeKey,
        })
      } else if (response.notFound) {
        pageElement = createElement(ThrowGoLayoutControlFlow, {
          digest: 'NEXT_HTTP_ERROR_FALLBACK;404',
          message: 'NEXT_HTTP_ERROR_FALLBACK;404',
          key: cacheNodeKey,
        })
      } else {
        pageElement = convertGoLayoutNode(
          response.node!,
          {},
          createElement,
          Fragment,
          Suspense,
          response.deferred
        )
      }
    } else if (isClientComponent) {
      if (cacheComponents) {
        // Params are omitted when Cache Components is enabled
        pageElement = createElement(ClientPageRoot, {
          Component: PageComponent,
          serverProvidedParams: null,
        })
      } else if (isPrerendering) {
        const promiseOfParams =
          createPrerenderParamsForClientSegment(currentParams)
        const promiseOfSearchParams = createPrerenderSearchParamsForClientPage()
        pageElement = createElement(ClientPageRoot, {
          Component: PageComponent,
          serverProvidedParams: {
            searchParams: query,
            params: currentParams,
            promises: [promiseOfSearchParams, promiseOfParams],
          },
        })
      } else {
        pageElement = createElement(ClientPageRoot, {
          Component: PageComponent,
          serverProvidedParams: {
            searchParams: query,
            params: currentParams,
            promises: null,
          },
        })
      }
    } else {
      // If we are passing params to a server component Page we need to track
      // their usage in case the current render mode tracks dynamic API usage.
      const params = createServerParamsForServerSegment(
        currentParams,
        optionalCatchAllParamName,
        varyParamsAccumulator
      )

      // If we are passing searchParams to a server component Page we need to
      // track their usage in case the current render mode tracks dynamic API
      // usage.
      let searchParams = createServerSearchParamsForServerPage(
        query,
        varyParamsAccumulator
      )

      if (isUseCacheFunction(PageComponent)) {
        const UseCachePageComponent: ComponentType<UseCachePageProps> =
          PageComponent

        pageElement = createElement(UseCachePageComponent, {
          params: params,
          searchParams: searchParams,
          $$isPage: true,
        })
      } else {
        pageElement = createElement(PageComponent, {
          params: params,
          searchParams: searchParams,
        })
      }
    }

    const isDefaultSegment = segment === DEFAULT_SEGMENT_KEY
    const pageFilePath =
      getConventionPathByType(tree, dir, 'page') ??
      getConventionPathByType(tree, dir, 'defaultPage')
    const segmentType = isDefaultSegment ? 'default' : 'page'
    const wrappedPageElement =
      isSegmentViewEnabled && pageFilePath
        ? createElement(
            SegmentViewNode,
            {
              key: cacheNodeKey + '-' + segmentType,
              type: segmentType,
              pagePath: pageFilePath,
            },
            pageElement
          )
        : pageElement

    return createTransportNode(
      ctx,
      transportSegment,
      prefetchHints,
      createElement(
        Fragment,
        {
          key: cacheNodeKey,
        },
        wrappedPageElement,
        layerAssets,
        MetadataOutlet ? createElement(MetadataOutlet, { tree }) : null
      ),
      parallelRouteNodes,
      loadingData,
      isPossiblyPartialResponse,

      varyParamsAccumulator
    )
  } else {
    const SegmentComponent = Component
    const isRootLayoutWithChildrenSlotAndAtLeastOneMoreSlot =
      rootLayoutAtThisLevel &&
      'children' in parallelRoutes &&
      Object.keys(parallelRoutes).length > 1

    let segmentNode: React.ReactNode

    if (isClientComponent) {
      let clientSegment: React.ReactNode
      if (cacheComponents) {
        // Params are omitted when Cache Components is enabled
        clientSegment = createElement(ClientSegmentRoot, {
          Component: SegmentComponent,
          slots: parallelRouteProps,
          serverProvidedParams: null,
        })
      } else if (isPrerendering) {
        const promiseOfParams =
          createPrerenderParamsForClientSegment(currentParams)

        clientSegment = createElement(ClientSegmentRoot, {
          Component: SegmentComponent,
          slots: parallelRouteProps,
          serverProvidedParams: {
            params: currentParams,
            promises: [promiseOfParams],
          },
        })
      } else {
        clientSegment = createElement(ClientSegmentRoot, {
          Component: SegmentComponent,
          slots: parallelRouteProps,
          serverProvidedParams: {
            params: currentParams,
            promises: null,
          },
        })
      }

      if (isRootLayoutWithChildrenSlotAndAtLeastOneMoreSlot) {
        let notfoundClientSegment: React.ReactNode
        let forbiddenClientSegment: React.ReactNode
        let unauthorizedClientSegment: React.ReactNode
        // TODO-APP: This is a hack to support unmatched parallel routes, which will throw `notFound()`.
        // This ensures that a `HTTPAccessFallbackBoundary` is available for when that happens,
        // but it's not ideal, as it needlessly invokes the `NotFound` component and renders the `RootLayout` twice.
        // We should instead look into handling the fallback behavior differently in development mode so that it doesn't
        // rely on the `NotFound` behavior.
        notfoundClientSegment = createErrorBoundaryClientSegmentRoot({
          ctx,
          ErrorBoundaryComponent: NotFound,
          errorElement: notFoundElement,
          ClientSegmentRoot,
          layerAssets,
          SegmentComponent,
          currentParams,
        })
        forbiddenClientSegment = createErrorBoundaryClientSegmentRoot({
          ctx,
          ErrorBoundaryComponent: Forbidden,
          errorElement: forbiddenElement,
          ClientSegmentRoot,
          layerAssets,
          SegmentComponent,
          currentParams,
        })
        unauthorizedClientSegment = createErrorBoundaryClientSegmentRoot({
          ctx,
          ErrorBoundaryComponent: Unauthorized,
          errorElement: unauthorizedElement,
          ClientSegmentRoot,
          layerAssets,
          SegmentComponent,
          currentParams,
        })
        if (
          notfoundClientSegment ||
          forbiddenClientSegment ||
          unauthorizedClientSegment
        ) {
          segmentNode = createElement(
            HTTPAccessFallbackBoundary,
            {
              key: cacheNodeKey,
              notFound: notfoundClientSegment,
              forbidden: forbiddenClientSegment,
              unauthorized: unauthorizedClientSegment,
            },
            layerAssets,
            clientSegment
          )
        } else {
          segmentNode = createElement(
            Fragment,
            {
              key: cacheNodeKey,
            },
            layerAssets,
            clientSegment
          )
        }
      } else {
        segmentNode = createElement(
          Fragment,
          {
            key: cacheNodeKey,
          },
          layerAssets,
          clientSegment
        )
      }
    } else if (isGoLayout) {
      // `layout.go` renders through a Go worker; the JSON node tree it
      // returns becomes ordinary React elements (slots substituted with
      // the parallel-route elements above) so Flight, SSR and hydration
      // flow through the standard pipeline unchanged.
      if (process.env.NEXT_RUNTIME === 'edge') {
        throw new InvariantError(
          'layout.go is not supported in the Edge Runtime; use layout.tsx'
        )
      }
      const { renderGoLayout } =
        require('../lib/native-layout.external') as typeof import('../lib/native-layout.external')
      const headers = collectGoRequestHeaders(workUnitStore)
      const response: GoLayoutResponse = await renderGoLayout(
        ctx.renderOpts.distDir ?? `${dir}/.next`,
        !!process.env.__NEXT_DEV_SERVER,
        {
          method: ctx.requestMethod ?? 'GET',
          url: `${ctx.url.pathname}${ctx.url.search ?? ''}`,
          headers,
          params: goValues(currentParams, true),
          searchParams: goValues(ctx.query),
          slots: Object.keys(parallelRouteProps),
        },
        'renderSignal' in workUnitStore ? workUnitStore.renderSignal : undefined
      )
      applyGoCookies(response, workUnitStore)
      // Redirect/notFound are deferred into a component Flight renders:
      // throwing during tree construction bypasses the Flight error
      // handling that turns a server component's redirect()/notFound()
      // into a response.
      let controlFlowElement: React.ReactNode | undefined
      if (response.redirect) {
        const status = response.redirect.status ?? 307
        controlFlowElement = createElement(ThrowGoLayoutControlFlow, {
          digest: `NEXT_REDIRECT;replace;${response.redirect.url};${status};`,
          message: `Redirect (${status}): ${response.redirect.url}`,
          key: cacheNodeKey,
        })
      } else if (response.notFound) {
        controlFlowElement = createElement(ThrowGoLayoutControlFlow, {
          digest: 'NEXT_HTTP_ERROR_FALLBACK;404',
          message: 'NEXT_HTTP_ERROR_FALLBACK;404',
          key: cacheNodeKey,
        })
      }
      const node = response.node!
      let goElement: React.ReactNode
      if (controlFlowElement) {
        goElement = controlFlowElement
      } else {
        if (rootLayoutAtThisLevel) {
          ensureGoLayoutHead(node)
        }
        goElement = convertGoLayoutNode(
          node,
          parallelRouteProps,
          createElement,
          Fragment,
          Suspense,
          response.deferred
        )
      }
      if (
        !controlFlowElement &&
        isRootLayoutWithChildrenSlotAndAtLeastOneMoreSlot
      ) {
        segmentNode = createElement(
          HTTPAccessFallbackBoundary,
          {
            key: cacheNodeKey,
            notFound: notFoundElement
              ? createElement(
                  Fragment,
                  null,
                  layerAssets,
                  convertGoLayoutNode(
                    node,
                    { ...parallelRouteProps, children: notFoundElement },
                    createElement,
                    Fragment,
                    Suspense,
                    response.deferred
                  )
                )
              : undefined,
          },
          layerAssets,
          goElement
        )
      } else {
        segmentNode = createElement(
          Fragment,
          {
            key: cacheNodeKey,
          },
          layerAssets,
          goElement
        )
      }
    } else {
      const params = createServerParamsForServerSegment(
        currentParams,
        optionalCatchAllParamName,
        varyParamsAccumulator
      )

      let serverSegment: React.ReactNode

      if (isUseCacheFunction(SegmentComponent)) {
        const UseCacheLayoutComponent: ComponentType<UseCacheLayoutProps> =
          SegmentComponent

        serverSegment = createElement(
          UseCacheLayoutComponent,
          {
            ...parallelRouteProps,
            params: params,
            $$isLayout: true,
          },
          // Force static children here so that they're validated.
          // See https://github.com/facebook/react/pull/34846
          parallelRouteProps.children
        )
      } else {
        serverSegment = createElement(
          SegmentComponent,
          {
            ...parallelRouteProps,
            params: params,
          },
          // Force static children here so that they're validated.
          // See https://github.com/facebook/react/pull/34846
          parallelRouteProps.children
        )
      }

      if (isRootLayoutWithChildrenSlotAndAtLeastOneMoreSlot) {
        // TODO-APP: This is a hack to support unmatched parallel routes, which will throw `notFound()`.
        // This ensures that a `HTTPAccessFallbackBoundary` is available for when that happens,
        // but it's not ideal, as it needlessly invokes the `NotFound` component and renders the `RootLayout` twice.
        // We should instead look into handling the fallback behavior differently in development mode so that it doesn't
        // rely on the `NotFound` behavior.
        segmentNode = createElement(
          HTTPAccessFallbackBoundary,
          {
            key: cacheNodeKey,
            notFound: notFoundElement
              ? createElement(
                  Fragment,
                  null,
                  layerAssets,
                  createElement(
                    SegmentComponent,
                    {
                      params: params,
                    },
                    notFoundStyles,
                    notFoundElement
                  )
                )
              : undefined,
          },
          layerAssets,
          serverSegment
        )
      } else {
        segmentNode = createElement(
          Fragment,
          {
            key: cacheNodeKey,
          },
          layerAssets,
          serverSegment
        )
      }
    }

    const layoutFilePath = getConventionPathByType(tree, dir, 'layout')
    const wrappedSegmentNode =
      isSegmentViewEnabled && layoutFilePath
        ? createElement(
            SegmentViewNode,
            {
              key: 'layout',
              type: 'layout',
              pagePath: layoutFilePath,
            },
            segmentNode
          )
        : segmentNode

    // For layouts we just render the component
    return createTransportNode(
      ctx,
      transportSegment,
      prefetchHints,
      wrappedSegmentNode,
      parallelRouteNodes,
      loadingData,
      isPossiblyPartialResponse,
      varyParamsAccumulator
    )
  }
}

function createErrorBoundaryClientSegmentRoot({
  ctx,
  ErrorBoundaryComponent,
  errorElement,
  ClientSegmentRoot,
  layerAssets,
  SegmentComponent,
  currentParams,
}: {
  ctx: AppRenderContext
  ErrorBoundaryComponent: ComponentType<any> | undefined
  errorElement: React.ReactNode
  ClientSegmentRoot: ComponentType<any>
  layerAssets: React.ReactNode
  SegmentComponent: ComponentType<any>
  currentParams: Params
}) {
  const {
    componentMod: { createElement, Fragment },
  } = ctx
  if (ErrorBoundaryComponent) {
    const notFoundParallelRouteProps = {
      children: errorElement,
    }
    return createElement(
      Fragment,
      null,
      layerAssets,
      createElement(ClientSegmentRoot, {
        Component: SegmentComponent,
        slots: notFoundParallelRouteProps,
        params: currentParams,
      })
    )
  }
  return null
}

export function getRootParams(
  loaderTree: LoaderTree,
  getDynamicParamFromSegment: GetDynamicParamFromSegment
): Params {
  return getRootParamsImpl({}, loaderTree, getDynamicParamFromSegment)
}

function getRootParamsImpl(
  parentParams: Params,
  loaderTree: LoaderTree,
  getDynamicParamFromSegment: GetDynamicParamFromSegment
): Params {
  const {
    modules: { layout },
    parallelRoutes,
  } = parseLoaderTree(loaderTree)

  const segmentParam = getDynamicParamFromSegment(loaderTree)

  let currentParams: Params = parentParams
  if (segmentParam && segmentParam.value !== null) {
    currentParams = {
      ...parentParams,
      [segmentParam.param]: segmentParam.value,
    }
  }

  const isRootLayout = typeof layout !== 'undefined'

  if (isRootLayout) {
    return currentParams
  } else if (!parallelRoutes.children) {
    // This should really be an error but there are bugs in Turbopack that cause
    // the _not-found LoaderTree to not have any layouts. For rootParams sake
    // this is somewhat irrelevant when you are not customizing the 404 page.
    // If you are customizing 404
    // TODO update rootParams to make all params optional if `/app/not-found.tsx` is defined
    return currentParams
  } else {
    return getRootParamsImpl(
      currentParams,
      // We stop looking for root params as soon as we hit the first layout
      // and it is not possible to use parallel route children above the root layout
      // so every parallelRoutes object that this function can visit will necessarily
      // have a single `children` prop and no others.
      parallelRoutes.children,
      getDynamicParamFromSegment
    )
  }
}

async function createBoundaryConventionElement({
  ctx,
  conventionName,
  Component,
  styles,
  tree,
}: {
  ctx: AppRenderContext
  conventionName:
    | 'not-found'
    | 'error'
    | 'loading'
    | 'forbidden'
    | 'unauthorized'
  Component: ComponentType<any> | undefined
  styles: React.ReactNode | undefined
  tree: LoaderTree
}) {
  const {
    componentMod: { createElement, Fragment },
  } = ctx
  const isSegmentViewEnabled = !!process.env.__NEXT_DEV_SERVER
  const dir =
    (process.env.NEXT_RUNTIME === 'edge'
      ? process.env.__NEXT_EDGE_PROJECT_DIR
      : ctx.renderOpts.dir) || ''
  const { SegmentViewNode } = ctx.componentMod
  const element = Component
    ? createElement(Fragment, null, createElement(Component, null), styles)
    : undefined

  const pagePath = getConventionPathByType(tree, dir, conventionName)

  const wrappedElement =
    isSegmentViewEnabled && element
      ? createElement(
          SegmentViewNode,
          {
            key: cacheNodeKey + '-' + conventionName,
            type: conventionName,
            // TODO: Discovered when moving to `createElement`.
            // `SegmentViewNode` doesn't support undefined `pagePath`
            pagePath: pagePath!,
          },
          element
        )
      : element

  return [wrappedElement, pagePath] as const
}

type GoCreateElement = (
  type: any,
  props: any,
  ...children: any[]
) => React.ReactNode

/**
 * Collects request headers for a Go worker call. Null-prototype map: a
 * header or param literally named `constructor`/`toString` must not resolve
 * through the prototype. Prerenders have no request headers to send.
 */
function collectGoRequestHeaders(
  workUnitStore: WorkUnitStore
): Record<string, string[]> {
  const headers: Record<string, string[]> = Object.create(null)
  switch (workUnitStore.type) {
    case 'request':
      workUnitStore.headers.forEach((value, name) => {
        ;(headers[name] ??= []).push(value)
      })
      break
    case 'prerender':
    case 'prerender-runtime':
    case 'prerender-legacy':
    case 'cache':
    case 'private-cache':
    case 'prerender-client':
    case 'validation-client':
    case 'unstable-cache':
    case 'build-time-generator':
      break
    default:
      workUnitStore satisfies never
  }
  return headers
}

function goValues(
  record: Record<string, unknown>,
  decode = false
): Record<string, string[]> {
  const out: Record<string, string[]> = Object.create(null)
  for (const [key, value] of Object.entries(record)) {
    out[key] = (Array.isArray(value) ? value : [value]).map((entry) => {
      const stringValue = String(entry)
      if (!decode) return stringValue
      // Route params arrive percent-encoded in segment keys; TSX pages
      // receive them decoded, so Go workers get the same values.
      try {
        return decodeURIComponent(stringValue)
      } catch {
        return stringValue
      }
    })
  }
  return out
}

/** Applies cookies a Go layout/page set to the request store, if any. */
function applyGoCookies(
  response: GoLayoutResponse,
  workUnitStore: WorkUnitStore
): void {
  if (!response.setCookies) return
  switch (workUnitStore.type) {
    case 'request':
      {
        // The cookie store keys by name; dedupe identical (name, path,
        // domain) entries keeping the last, so repeats don't collapse
        // unrelated distinct cookies silently beyond store semantics.
        // (Conflicting same-name/different-path cookies are rejected by the
        // Go handler before they reach here.)
        const byKey = new Map<string, (typeof response.setCookies)[number]>()
        for (const cookie of response.setCookies) {
          byKey.set(
            `${cookie.name}\n${cookie.path ?? ''}\n${cookie.domain ?? ''}`,
            cookie
          )
        }
        for (const cookie of byKey.values()) {
          workUnitStore.mutableCookies.set({
            name: cookie.name,
            value: cookie.value,
            ...(cookie.path ? { path: cookie.path } : null),
            ...(cookie.domain ? { domain: cookie.domain } : null),
            ...(cookie.maxAge !== undefined ? { maxAge: cookie.maxAge } : null),
            ...(cookie.expires !== undefined
              ? { expires: new Date(cookie.expires * 1000) }
              : null),
            ...(cookie.httpOnly ? { httpOnly: true } : null),
            ...(cookie.secure ? { secure: true } : null),
            ...(cookie.sameSite
              ? {
                  sameSite: cookie.sameSite.toLowerCase() as
                    | 'lax'
                    | 'strict'
                    | 'none',
                }
              : null),
          })
        }
      }
      break
    case 'prerender':
    case 'prerender-runtime':
    case 'prerender-legacy':
    case 'cache':
    case 'private-cache':
    case 'prerender-client':
    case 'validation-client':
    case 'unstable-cache':
    case 'build-time-generator':
      break
    default:
      workUnitStore satisfies never
  }
}

/**
 * Descriptor entry for a `page.go`, mirroring Rust's
 * `go_page_descriptor_base`: `app<route>[.<slot>].native.json`. The route
 * comes from the normalized page path with intercept markers (`(.)photo`)
 * stripped; the slot comes from the rendered parallel slot, falling back
 * to the `@<slot>` directory in the page's source path (intercepted pages
 * render through a slot subtree whose key does not survive to the page
 * segment in every tree shape).
 */
function goPageDescriptorEntry(
  pagePath: string,
  pageFilePath: string | undefined,
  slotKey: string | undefined
): string {
  const route =
    normalizeAppPath(pagePath)
      .split('/')
      .map((segment) => segment.replace(/^\(.*?\)/, ''))
      .join('/') || '/'
  let slot = slotKey && slotKey !== 'children' ? slotKey : undefined
  if (!slot && pageFilePath) {
    slot = pageFilePath.match(/[\\/]@([^\\/]+)[\\/]/)?.[1]
  }
  if (!slot) {
    return `app${route}.native.json`
  }
  // Slot descriptors carry an FNV-1a suffix of the encoded selection key
  // (`route#slot`, `encodeURIComponent` per part) so a literal route
  // segment like `foo.modal` can never collide with the `@modal` slot of
  // `/foo`. Mirrors `go_page_descriptor_base`/`go_page_selection_key`.
  const selectionKey = `${encodeURIComponent(route)}#${encodeURIComponent(slot)}`
  let hash = BigInt('14695981039346656037')
  for (const byte of new TextEncoder().encode(selectionKey)) {
    hash ^= BigInt(byte)
    hash = (hash * BigInt('1099511628211')) & BigInt('0xffffffffffffffff')
  }
  return `app${route}.s${hash.toString(16).padStart(16, '0')}.native.json`
}

/**
 * Server component that throws a Go layout control-flow signal (redirect /
 * not-found digest) when Flight renders it, so the request follows the same
 * handling as `redirect()` / `notFound()` thrown from a TSX layout.
 */
function ThrowGoLayoutControlFlow(props: {
  digest: string
  message: string
}): never {
  const error = new Error(props.message) as Error & { digest: string }
  error.digest = props.digest
  throw error
}

/**
 * Converts a `layout.go` JSON node tree into React elements. Slot nodes are
 * replaced with the already-created parallel-route elements, so the Go tree
 * composes with Flight/SSR exactly like a TSX layout returning host elements
 * around `{children}`.
 */
function convertGoLayoutNode(
  node: GoLayoutNode,
  slots: { [key: string]: React.ReactNode },
  createElement: GoCreateElement,
  Fragment: ComponentType<any>,
  Suspense: ComponentType<any>,
  deferred?: Map<number, Promise<GoLayoutNode>>
): React.ReactNode {
  switch (node.t) {
    case 'text':
      return node.text
    case 'slot':
      return slots[node.name] ?? null
    case 'deferred': {
      const promise = deferred?.get(node.id)
      if (!promise) return null
      // Async server component: Flight streams the shell with the fallback
      // first and swaps this subtree in when the Go worker frame arrives.
      const DeferredGoNode = async () =>
        convertGoLayoutNode(
          await promise,
          slots,
          createElement,
          Fragment,
          Suspense,
          deferred
        )
      return createElement(
        Suspense,
        { fallback: null },
        createElement(DeferredGoNode, null)
      )
    }
    case 'fragment':
      return createElement(
        Fragment,
        null,
        ...(node.children ?? []).map((child) =>
          convertGoLayoutNode(
            child,
            slots,
            createElement,
            Fragment,
            Suspense,
            deferred
          )
        )
      )
    case 'element': {
      const props: Record<string, unknown> = {}
      for (const [name, value] of node.attrs ?? []) {
        // Go authors write HTML attribute names; React DOM wants props.
        // `style` in particular must be an object, not a CSS string.
        if (name === 'class') {
          props.className = value
        } else if (name === 'for') {
          props.htmlFor = value
        } else if (name === 'style' && typeof value === 'string') {
          props.style = parseStyleString(value)
        } else {
          props[name] = value
        }
      }
      return createElement(
        node.tag,
        props,
        ...(node.children ?? []).map((child) =>
          convertGoLayoutNode(
            child,
            slots,
            createElement,
            Fragment,
            Suspense,
            deferred
          )
        )
      )
    }
  }
}

/**
 * Parses a CSS declaration string (`"color:red; margin-top: 1px"`) into the
 * style object React DOM requires. Custom properties (`--x`) keep their
 * name; vendor prefixes camel-case (`-webkit-line-clamp` → `WebkitLineClamp`,
 * `-ms-transform` → `msTransform`). Declarations without a colon are skipped.
 */
/**
 * Splits a CSS declaration list on top-level semicolons only — semicolons
 * inside quoted strings (`--label:'a;b'`) or parentheses
 * (`url(data:image/png;base64,...)`) stay part of their declaration.
 */
function splitCssDeclarations(css: string): string[] {
  const declarations: string[] = []
  let depth = 0
  let quote: string | null = null
  let start = 0
  for (let i = 0; i < css.length; i++) {
    const char = css[i]
    if (!quote && char === '\\') {
      // Escaped character outside quotes (e.g. `\;` in a custom property):
      // never a delimiter.
      i++
      continue
    }
    if (quote) {
      if (char === '\\') {
        i++
      } else if (char === quote) {
        quote = null
      }
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
    } else if (char === '(') {
      depth++
    } else if (char === ')') {
      depth = Math.max(0, depth - 1)
    } else if (char === ';' && depth === 0) {
      declarations.push(css.slice(start, i))
      start = i + 1
    }
  }
  declarations.push(css.slice(start))
  return declarations
}

function parseStyleString(css: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const declaration of splitCssDeclarations(css)) {
    const separator = declaration.indexOf(':')
    if (separator < 0) continue
    const property = declaration.slice(0, separator).trim()
    const value = declaration.slice(separator + 1).trim()
    if (!property || !value) continue
    let key: string
    if (property.startsWith('--')) {
      key = property
    } else if (property.startsWith('-ms-')) {
      key =
        'ms' +
        property
          .slice(4)
          .replace(/-([a-z])/g, (_, char: string) => char.toUpperCase())
          .replace(/^./, (char) => char.toUpperCase())
    } else if (property.startsWith('-')) {
      key = property
        .slice(1)
        .replace(/-([a-z])/g, (_, char: string) => char.toUpperCase())
        .replace(/^./, (char) => char.toUpperCase())
    } else {
      key = property.replace(/-([a-z])/g, (_, char: string) =>
        char.toUpperCase()
      )
    }
    out[key] = value
  }
  return out
}

/**
 * React DOM hoists metadata and Next.js injects required scripts into
 * `<head>`. A TSX root layout that omits `<head>` still hydrates because
 * React creates it; do the same for a Go root `<html>` so server-inserted
 * HTML has somewhere to go.
 */
function ensureGoLayoutHead(node: GoLayoutNode): void {
  if (node.t !== 'element' || node.tag !== 'html') return
  node.children ??= []
  if (
    !node.children.some(
      (child) => child.t === 'element' && child.tag === 'head'
    )
  ) {
    node.children.unshift({
      t: 'element',
      tag: 'head',
      attrs: [],
      children: [],
    })
  }
}

function createTransportNode(
  ctx: AppRenderContext,
  segment: TransportSegment,
  prefetchHints: number,
  rsc: React.ReactNode,
  children: Map<string, PartialTransportNode> | undefined,
  loading: LoadingModuleData | null,
  isPossiblyPartialResponse: boolean,
  varyParamsAccumulator: VaryParamsAccumulator | null
): PartialTransportNode {
  const createElement = ctx.componentMod.createElement
  if (loading !== null) {
    // If a loading.tsx boundary is present, wrap the component data in an
    // additional context provider to pass the loading data to the next
    // set of children.
    // NOTE: The reason this is a separate wrapper from LayoutRouter is because
    // not all segments render a LayoutRouter component, e.g. the root segment.
    const LoadingBoundaryProvider = ctx.componentMod.LoadingBoundaryProvider
    rsc = createElement(LoadingBoundaryProvider, {
      loading: loading,
      children: rsc,
    })
  }
  const node: PartialTransportNode = {
    s: segment,
  }
  if (prefetchHints !== 0) {
    node.h = prefetchHints
  }
  node.d = {
    r: rsc,
    p: isPossiblyPartialResponse,
    // The accumulator is itself the AsyncIterable<string> that Flight
    // serializes into the segment's render output.
    v: varyParamsAccumulator,
  }
  if (children !== undefined) {
    node.c = children
  }
  return node
}
