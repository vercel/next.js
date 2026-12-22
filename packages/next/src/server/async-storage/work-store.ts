import type { WorkStore } from '../app-render/work-async-storage.external'
import type { IncrementalCache } from '../lib/incremental-cache'
import type { RenderOpts } from '../app-render/types'
import type { FetchMetric } from '../base-http'
import type { RequestLifecycleOpts } from '../base-server'
import type { AppSegmentConfig } from '../../build/segment-config/app/app-segment-config'
import type {
  ValidationLevel,
  ResolvedCacheLifeProfiles,
} from '../config-shared'

import { AfterContext } from '../after/after-context'

import { normalizeAppPath } from '../../shared/lib/router/utils/app-paths'
import { createLazyResult, type LazyResult } from '../lib/lazy-result'
import { getCacheHandlerEntries } from '../use-cache/handlers'
import {
  createSnapshot,
  runWithRequestStores,
} from '../app-render/async-local-storage'
import type { DigestedError } from '../app-render/create-error-handler'

export type WorkStoreContext = {
  /**
   * The page that is being rendered. This relates to the path to the page file.
   */
  page: string

  isPrefetchRequest?: boolean
  nonce?: string
  renderOpts: {
    cacheLifeProfiles: ResolvedCacheLifeProfiles
    staticPageGenerationTimeout: number
    incrementalCache?: IncrementalCache
    /**
     * The hash of the most recent server component change (dev only). Included
     * in `"use cache"` cache keys so that cached entries are revalidated after
     * an edit, for every client, regardless of whether it runs the HMR client.
     */
    hmrRefreshHash?: string
    isOnDemandRevalidate?: boolean
    cacheComponents: boolean
    validationLevel: ValidationLevel
    fetchCache?: AppSegmentConfig['fetchCache']
    pendingWaitUntil?: Promise<any>
    experimental: Pick<
      RenderOpts['experimental'],
      | 'isRoutePPREnabled'
      | 'authInterrupts'
      | 'useCacheTimeout'
      | 'durableUseCacheEntries'
    >

    /**
     * Fetch metrics attached in patch-fetch.ts
     **/
    fetchMetrics?: FetchMetric[]

    /**
     * A hack around accessing the store value outside the context of the
     * request.
     *
     * @internal
     * @deprecated should only be used as a temporary workaround
     */
    // TODO: remove this when we resolve accessing the store outside the execution context
    store?: WorkStore
  } & Pick<
    // Pull some properties from RenderOpts so that the docs are also
    // mirrored.
    RenderOpts,
    | 'assetPrefix'
    | 'isBuildTimePrerendering'
    | 'isDraftMode'
    | 'isDebugDynamicAccesses'
  > &
    RequestLifecycleOpts &
    Partial<Pick<RenderOpts, 'reactLoadableManifest'>>

  /**
   * The deployment ID of the current build.
   */
  deploymentId: string

  /**
   * The build ID of the current build.
   */
  buildId: string

  // Tags that were previously revalidated (e.g. by a redirecting server action)
  // and have already been sent to cache handlers.
  previouslyRevalidatedTags: string[]
}

const EMPTY_REACT_LOADABLE_MANIFEST = {}

export function createWorkStore(context: WorkStoreContext): WorkStore {
  return createWorkStoreImpl(context, !!process.env.__NEXT_DEV_SERVER)
}

export function createPrerenderWorkStore(context: WorkStoreContext): WorkStore {
  return createWorkStoreImpl(
    context,
    !!process.env.__NEXT_DEV_SERVER ||
      !!process.env.NEXT_DEBUG_BUILD ||
      process.env.NEXT_SSG_FETCH_METRICS === '1'
  )
}

const WORK_STORE_IMPL = Symbol('next.workStoreImpl')
const LAZY_INCREMENTAL_CACHE_SYMBOL = Symbol.for('next.lazyIncrementalCache')
let lastNormalizedPage: string | undefined
let lastNormalizedRoute = ''

function normalizeAppPathCached(page: string): string {
  if (page === lastNormalizedPage) return lastNormalizedRoute
  const route = normalizeAppPath(page)
  lastNormalizedPage = page
  lastNormalizedRoute = route
  return route
}

export function getCreatedAfterContext(
  store: WorkStore
): AfterContext | undefined {
  if (WORK_STORE_IMPL in store) {
    return (store as WorkStoreBase)._afterContext
  }
  return store.afterContext
}

function runInCleanRequestStores<R, TArgs extends any[]>(
  fn: (...args: TArgs) => R,
  ...args: TArgs
): R {
  return runWithRequestStores(undefined, undefined, undefined, () =>
    fn(...args)
  )
}

abstract class WorkStoreBase implements WorkStore {
  readonly [WORK_STORE_IMPL] = true
  public readonly page: string
  public readonly route: string
  public abstract incrementalCache: IncrementalCache | undefined
  public readonly cacheLifeProfiles: WorkStore['cacheLifeProfiles']
  public readonly useCacheTimeout: WorkStore['useCacheTimeout']
  public readonly durableUseCacheEntries: boolean
  public readonly staticPageGenerationTimeout: number
  public readonly isBuildTimePrerendering: boolean | undefined
  public readonly fetchCache: WorkStore['fetchCache']
  public readonly isOnDemandRevalidate: boolean | undefined
  public requestId: string | undefined = undefined
  public htmlRequestId: string | undefined = undefined
  public readonly isDraftMode: boolean | undefined
  public readonly isPrefetchRequest: boolean | undefined
  public readonly buildId: string
  public readonly deploymentId: string
  public readonly reactLoadableManifest: WorkStore['reactLoadableManifest']
  public readonly assetPrefix: string
  public readonly nonce: string | undefined
  public readonly cacheComponentsEnabled: boolean
  public readonly validationLevel: WorkStore['validationLevel']
  public readonly previouslyRevalidatedTags: string[]
  public readonly requestStartTime: number
  public readonly runInCleanSnapshot: WorkStore['runInCleanSnapshot']
  public readonly shouldTrackFetchMetrics: boolean
  public clientComponentLoadTracker: WorkStore['clientComponentLoadTracker'] =
    undefined

  public _afterContext: AfterContext | undefined = undefined
  protected _renderOpts: WorkStoreContext['renderOpts']
  private _refreshTags: Map<string, LazyResult<void>> | undefined = undefined
  private _reactServerErrors: Map<string, DigestedError> | undefined = undefined

  constructor(context: WorkStoreContext, shouldTrackFetchMetrics: boolean) {
    const {
      page,
      renderOpts,
      isPrefetchRequest,
      buildId,
      deploymentId,
      previouslyRevalidatedTags,
      nonce,
    } = context
    this.page = page
    this.route = normalizeAppPathCached(page)
    this._renderOpts = renderOpts
    this.cacheLifeProfiles = renderOpts.cacheLifeProfiles
    this.useCacheTimeout = renderOpts.experimental.useCacheTimeout
    // Durability metadata is only generated by Turbopack production builds.
    // In the precompiled route runtimes, `process.env.TURBOPACK` is replaced
    // with the bundler flag that the app's `module.compiled.js` passes in.
    this.durableUseCacheEntries =
      !!process.env.TURBOPACK && renderOpts.experimental.durableUseCacheEntries
    this.staticPageGenerationTimeout = renderOpts.staticPageGenerationTimeout
    this.isBuildTimePrerendering = renderOpts.isBuildTimePrerendering
    this.fetchCache = renderOpts.fetchCache
    this.isOnDemandRevalidate = renderOpts.isOnDemandRevalidate
    this.isDraftMode = renderOpts.isDraftMode
    this.isPrefetchRequest = isPrefetchRequest
    this.buildId = buildId
    this.deploymentId = deploymentId
    this.reactLoadableManifest =
      renderOpts?.reactLoadableManifest || EMPTY_REACT_LOADABLE_MANIFEST
    this.assetPrefix = renderOpts?.assetPrefix || ''
    this.nonce = nonce
    this.cacheComponentsEnabled = renderOpts.cacheComponents
    this.validationLevel = renderOpts.validationLevel
    this.previouslyRevalidatedTags = previouslyRevalidatedTags
    this.requestStartTime = performance.timeOrigin + performance.now()
    this.runInCleanSnapshot = renderOpts.cacheComponents
      ? createSnapshot()
      : runInCleanRequestStores
    this.shouldTrackFetchMetrics = shouldTrackFetchMetrics
    // Eagerly initialize refreshTagsByCacheKind when cacheComponents is enabled
    // so cache-handler setup (which may read Date.now()) runs outside the
    // prerender work-unit scope.
    if (renderOpts.cacheComponents) {
      this._refreshTags = createRefreshTagsByCacheKind()
    }
  }

  get afterContext(): AfterContext {
    return (this._afterContext ??= createAfterContext(this._renderOpts))
  }

  get refreshTagsByCacheKind(): Map<string, LazyResult<void>> {
    return (this._refreshTags ??= this.runInCleanSnapshot(
      createRefreshTagsByCacheKind
    ))
  }

  set refreshTagsByCacheKind(val: Map<string, LazyResult<void>>) {
    this._refreshTags = val
  }

  get reactServerErrorsByDigest(): Map<string, DigestedError> {
    return (this._reactServerErrors ??= new Map())
  }

  set reactServerErrorsByDigest(val: Map<string, DigestedError>) {
    this._reactServerErrors = val
  }
}

class WorkStoreImpl extends WorkStoreBase {
  public incrementalCache: IncrementalCache | undefined

  constructor(context: WorkStoreContext, shouldTrackFetchMetrics: boolean) {
    super(context, shouldTrackFetchMetrics)
    this.incrementalCache =
      context.renderOpts.incrementalCache ||
      // TODO(as-any): pre-existing cast, not yet reviewed
      // eslint-disable-next-line @next/internal/no-as-any
      (globalThis as any).__incrementalCache
  }
}

class LazyIncrementalCacheWorkStoreImpl extends WorkStoreBase {
  private _incrementalCacheOverride: IncrementalCache | undefined = undefined
  private _hasIncrementalCacheOverride = false

  get incrementalCache(): IncrementalCache | undefined {
    if (this._hasIncrementalCacheOverride) {
      return this._incrementalCacheOverride
    }
    return (
      this._renderOpts.incrementalCache ||
      // TODO(as-any): pre-existing cast, not yet reviewed
      // eslint-disable-next-line @next/internal/no-as-any
      (globalThis as any).__incrementalCache
    )
  }

  set incrementalCache(val: IncrementalCache | undefined) {
    this._hasIncrementalCacheOverride = true
    this._incrementalCacheOverride = val
  }
}

function createWorkStoreImpl(
  context: WorkStoreContext,
  shouldTrackFetchMetrics: boolean
): WorkStore {
  const { renderOpts } = context
  const hasLazyInc =
    Boolean(
      (renderOpts as unknown as Record<symbol, unknown>)[
        LAZY_INCREMENTAL_CACHE_SYMBOL
      ]
    ) ||
    Boolean(
      Object.getOwnPropertyDescriptor(renderOpts, 'incrementalCache')?.get
    )
  const store = hasLazyInc
    ? new LazyIncrementalCacheWorkStoreImpl(context, shouldTrackFetchMetrics)
    : new WorkStoreImpl(context, shouldTrackFetchMetrics)
  // TODO: remove this when we resolve accessing the store outside the execution context
  renderOpts.store = store
  return store
}

function createAfterContext(renderOpts: RequestLifecycleOpts): AfterContext {
  const { waitUntil, onClose, onAfterTaskError } = renderOpts
  return new AfterContext({
    waitUntil,
    onClose,
    onTaskError: onAfterTaskError,
  })
}

/**
 * Creates a map with lazy results that refresh tags for the respective cache
 * kind when they're awaited for the first time.
 */
function createRefreshTagsByCacheKind(): Map<string, LazyResult<void>> {
  const refreshTagsByCacheKind = new Map<string, LazyResult<void>>()
  const cacheHandlers = getCacheHandlerEntries()

  if (cacheHandlers) {
    for (const [kind, cacheHandler] of cacheHandlers) {
      if ('refreshTags' in cacheHandler) {
        refreshTagsByCacheKind.set(
          kind,
          createLazyResult(async () => cacheHandler.refreshTags())
        )
      }
    }
  }

  return refreshTagsByCacheKind
}
