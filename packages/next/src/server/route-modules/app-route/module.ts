import type { NextConfig } from '../../config-shared'
import type { AppRouteRouteDefinition } from '../../route-definitions/app-route-route-definition'
import type { AppSegmentConfig } from '../../../build/segment-config/app/app-segment-config'
import type { NextRequest } from '../../web/spec-extension/request'
import type { NextURL } from '../../web/next-url'
import type { DeepReadonly } from '../../../shared/lib/deep-readonly'
import type { WorkUnitStore } from '../../app-render/work-unit-async-storage.external'
import type { __ApiPreviewProps } from '../../api-utils'

import {
  RouteModule,
  type RouteModuleHandleContext,
  type RouteModuleOptions,
} from '../route-module'
import {
  createRequestStoreForAPI,
  getAccessedMutableCookies,
} from '../../async-storage/request-store'
import {
  createPrerenderWorkStore,
  createWorkStore,
  type WorkStoreContext,
} from '../../async-storage/work-store'
import { type HTTP_METHOD, HTTP_METHODS, isHTTPMethod } from '../../web/http'
import {
  getDerivedTags,
  getImplicitTagsSync,
  type ImplicitTags,
} from '../../lib/implicit-tags'
import { NEXT_RESPONSE_NO_MIDDLEWARE_HEADERS } from '../../web/utils'
import { runWithRequestStores } from '../../app-render/async-local-storage'
import { patchFetch } from '../../lib/patch-fetch'
import { NEXT_PATCH_SYMBOL } from '../../lib/patch-fetch-symbol'
import { getTracer } from '../../lib/trace/tracer'
import {
  AppRouteRouteHandlersSpan,
  AppRouteRouteModuleSpan,
} from '../../lib/trace/constants'
import * as Log from '../../../build/output/log'
import { autoImplementMethods } from './helpers/auto-implement-methods'
import {
  appendMutableCookies,
  getModifiedCookieValues,
  type ReadonlyRequestCookies,
} from '../../web/spec-extension/adapters/request-cookies'
import { HeadersAdapter } from '../../web/spec-extension/adapters/headers'
import { RequestCookiesAdapter } from '../../web/spec-extension/adapters/request-cookies'
import { parsedUrlQueryToParams } from './helpers/parsed-url-query-to-params'
import {
  Phase,
  printDebugThrownValueForProspectiveRender,
} from '../../app-render/prospective-render-utils'

import * as serverHooks from '../../../client/components/hooks-server-context'
import { DynamicServerError } from '../../../client/components/hooks-server-context'

import {
  workAsyncStorage,
  type WorkStore,
} from '../../app-render/work-async-storage.external'
import {
  workUnitAsyncStorage,
  type RequestStore,
  type PrerenderStore,
} from '../../app-render/work-unit-async-storage.external'
import {
  actionAsyncStorage,
  type ActionStore,
} from '../../app-render/action-async-storage.external'
import * as sharedModules from './shared-modules'
import { getIsPossibleServerAction } from '../../lib/server-action-request-meta'
import { RequestCookies } from 'next/dist/compiled/@edge-runtime/cookies'
import { cleanURL } from './helpers/clean-url'
import { StaticGenBailoutError } from '../../../client/components/static-generation-bailout'
import { isStaticGenEnabled } from './helpers/is-static-gen-enabled'
import {
  abortAndThrowOnSynchronousRequestDataAccess,
  createDynamicTrackingState,
  getFirstDynamicReason,
} from '../../app-render/dynamic-rendering'
import { ReflectAdapter } from '../../web/spec-extension/adapters/reflect'
import { CacheSignal } from '../../app-render/cache-signal'
import { runInSequentialTasks } from '../../app-render/app-render-render-utils'
import {
  DANGEROUSLY_runPendingImmediatesAfterCurrentTask,
  expectNoPendingImmediates,
  ImmediateTracker,
  runWithNativeImmediateTracking,
  unpatchedSetImmediate,
} from '../../node-environment-extensions/fast-set-immediate.external'
import { createPromiseWithResolvers } from '../../../shared/lib/promise-with-resolvers'
import { createServerParamsForRoute } from '../../request/params'
import type { AppSegment } from '../../../build/segment-config/app/app-segments'
import {
  getRedirectStatusCodeFromError,
  getURLFromRedirectError,
} from '../../../client/components/redirect'
import {
  isRedirectError,
  type RedirectError,
} from '../../../client/components/redirect-error'
import {
  getAccessFallbackHTTPStatus,
  isHTTPAccessFallbackError,
} from '../../../client/components/http-access-fallback/http-access-fallback'
import { RedirectStatusCode } from '../../../client/components/redirect-status-code'
import { INFINITE_CACHE } from '../../../lib/constants'
import { trackPendingModules } from '../../app-render/module-loading/track-module-loading.external'
import { InvariantError } from '../../../shared/lib/invariant-error'
import { LazyModule } from '../../lib/lazy-module'
import { createPrerenderResumeDataCache } from '../../resume-data-cache/resume-data-cache'
import {
  createRouteHandlerRequestInUseCacheError,
  createRouteHandlerRequestInUnstableCacheError,
} from '../../use-cache/use-cache-messages'

type AppRouteRequestInsightsRuntime = {
  getRequestInsightsIdentity: typeof import('../../lib/trace/request-insights-identity').getRequestInsightsIdentity
  recordRequestInsightSource: typeof import('../../lib/trace/request-insights').recordRequestInsightSource
}

let appRouteRequestInsightsRuntime: AppRouteRequestInsightsRuntime | undefined

function markAppRouteRequestSource(): void {
  if (process.env.__NEXT_DEV_SERVER && process.env.__NEXT_REQUEST_INSIGHTS) {
    if (!appRouteRequestInsightsRuntime) {
      const { getRequestInsightsIdentity } =
        require('../../lib/trace/request-insights-identity') as typeof import('../../lib/trace/request-insights-identity')
      const { recordRequestInsightSource } =
        require('../../lib/trace/request-insights') as typeof import('../../lib/trace/request-insights')

      appRouteRequestInsightsRuntime = {
        getRequestInsightsIdentity,
        recordRequestInsightSource,
      }
    }

    const identity = appRouteRequestInsightsRuntime.getRequestInsightsIdentity()
    if (identity) {
      appRouteRequestInsightsRuntime.recordRequestInsightSource(
        identity,
        'app-route'
      )
    }
  }
}

export class WrappedNextRouterError {
  constructor(
    public readonly error: RedirectError,
    public readonly headers?: Headers
  ) {}
}

/**
 * The AppRouteModule is the type of the module exported by the bundled App
 * Route module.
 */
export type AppRouteModule = typeof import('../../../build/templates/app-route')

export type AppRouteSharedContext = {
  buildId: string
  deploymentId: string
}

/**
 * AppRouteRouteHandlerContext is the context that is passed to the route
 * handler for app routes.
 */
export interface AppRouteRouteHandlerContext extends RouteModuleHandleContext {
  renderOpts: WorkStoreContext['renderOpts'] & CollectedCacheInfo
  previewProps: DeepReadonly<__ApiPreviewProps>
  sharedContext: AppRouteSharedContext
  /** Pre-parsed pathname + search from RouteModule.prepare to avoid forcing lazy NextRequest.nextUrl. */
  requestUrl?: { pathname: string; search: string }
}

type CollectedCacheInfo = {
  collectedTags?: string
  collectedRevalidate?: number
  collectedExpire?: number
  collectedStale?: number
}

/**
 * AppRouteHandlerFnContext is the context that is passed to the handler as the
 * second argument.
 */
type AppRouteHandlerFnContext = {
  params?: Promise<Record<string, string | string[] | undefined>>
}

type PreparedAppRouteExecution = {
  handler: AppRouteHandlerFn
  dynamic: AppSegmentConfig['dynamic']
  hasNonStaticMethods: boolean
  actionStore: ActionStore
  getImplicitTags: () => ImplicitTags
  requestStore: RequestStore
}

/**
 * Handler function for app routes. If a non-Response value is returned, an error
 * will be thrown.
 */
export type AppRouteHandlerFn = (
  /**
   * Incoming request object.
   */
  req: NextRequest,
  /**
   * Context properties on the request (including the parameters if this was a
   * dynamic route).
   */
  ctx: AppRouteHandlerFnContext
) => unknown

/**
 * AppRouteHandlers describes the handlers for app routes that is provided by
 * the userland module.
 */
export type AppRouteHandlers = {
  [method in HTTP_METHOD]?: AppRouteHandlerFn
}

/**
 * AppRouteUserlandModule is the userland module that is provided for app
 * routes. This contains all the user generated code.
 */
export type AppRouteUserlandModule = AppRouteHandlers &
  Pick<
    AppSegmentConfig,
    'dynamic' | 'revalidate' | 'dynamicParams' | 'fetchCache'
  > &
  Pick<AppSegment, 'generateStaticParams'>

/**
 * AppRouteRouteModuleOptions is the options that are passed to the app route
 * module from the bundled code.
 */
export interface AppRouteRouteModuleOptions extends Omit<
  RouteModuleOptions<AppRouteRouteDefinition, AppRouteUserlandModule>,
  'userland'
> {
  readonly userland: () =>
    | AppRouteUserlandModule
    | Promise<AppRouteUserlandModule>
  readonly resolvedPagePath: string
  readonly nextConfigOutput: NextConfig['output']
  /**
   * Optional synchronous getter that returns the live userland module. When
   * provided (Turbopack dev mode), it is called on every request so that
   * server HMR updates are picked up without re-executing the entry chunk.
   * Using require() instead of import() keeps this synchronous so the time
   * spent here is not incorrectly attributed to application-code in timing.
   */
  readonly getUserland?: () => AppRouteUserlandModule
}

/**
 * AppRouteRouteHandler is the handler for app routes.
 */
export class AppRouteRouteModule extends RouteModule<
  AppRouteRouteDefinition,
  AppRouteUserlandModule
> {
  /**
   * A reference to the request async storage.
   */
  public readonly workUnitAsyncStorage = workUnitAsyncStorage

  /**
   * A reference to the static generation async storage.
   */
  public readonly workAsyncStorage = workAsyncStorage

  /**
   * An interface to call server hooks which interact with the underlying
   * storage.
   */
  public readonly serverHooks = serverHooks

  public static readonly sharedModules = sharedModules

  /**
   * A reference to the mutation related async storage, such as mutations of
   * cookies.
   */
  public readonly actionAsyncStorage = actionAsyncStorage

  public readonly resolvedPagePath: string
  public readonly nextConfigOutput: NextConfig['output'] | undefined

  // Loaded lazily since the route file may be an async module (top-level
  // await).
  private readonly _lazyUserland: LazyModule<AppRouteUserlandModule>
  // Synchronous per-request userland getter for Turbopack dev mode.
  // Called on every request to pick up server HMR updates.
  private readonly _getUserland?: () => AppRouteUserlandModule
  private _methods!: Record<HTTP_METHOD, AppRouteHandlerFn>
  private _hasNonStaticMethods!: boolean
  private _dynamic!: AppRouteUserlandModule['dynamic']
  private _userlandLoaded = false
  private readonly _derivedPageTags: string[]
  private readonly _patchFetchOptions = {
    workAsyncStorage: this.workAsyncStorage,
    workUnitAsyncStorage: this.workUnitAsyncStorage,
  }

  override get userland(): AppRouteUserlandModule {
    return this._lazyUserland.assertLoaded()
  }

  /**
   * Returns whether the userland route module has finished loading.
   *
   * @internal
   */
  public isUserlandLoaded(): boolean {
    return this._userlandLoaded
  }

  /**
   * Ensures the userland module is fully loaded before it's accessed via
   * `userland`. Required for route files that use top-level await, where
   * require() returns a promise instead of the module directly. Must be called
   * before accessing `userland` in contexts where the module may not yet be
   * resolved (e.g. the export/static-generation worker).
   */
  async ensureUserland(): Promise<void> {
    await this._lazyUserland.waitUntilLoaded()
  }

  constructor({
    userland,
    getUserland,
    definition,
    distDir,
    relativeProjectDir,
    resolvedPagePath,
    nextConfigOutput,
  }: AppRouteRouteModuleOptions) {
    super({
      userland: undefined! as AppRouteUserlandModule,
      definition,
      distDir,
      relativeProjectDir,
    })

    this.resolvedPagePath = resolvedPagePath
    this.nextConfigOutput = nextConfigOutput
    this._getUserland = getUserland
    this._derivedPageTags = getDerivedTags(definition.page)
    this._lazyUserland = new LazyModule(
      () =>
        getTracer().trace(
          AppRouteRouteModuleSpan.loadUserland,
          {
            spanName: 'load app route module',
            attributes: {
              'next.route': this.definition.pathname,
            },
          },
          userland
        ),
      (module) => this._onUserlandLoaded(module)
    )

    // output:export routes load eagerly, so that errors surface at module
    // load time (as a Redbox in dev) rather than at request time.
    if (nextConfigOutput === 'export') {
      this._lazyUserland.loadIfNeeded()
    }
  }

  private _onUserlandLoaded(userland: AppRouteUserlandModule): void {
    // Automatically implement some methods if they aren't implemented by the
    // userland module.
    this._methods = autoImplementMethods(userland)

    // Get the non-static methods for this route.
    this._hasNonStaticMethods = hasNonStaticMethods(userland)

    // Get the dynamic property from the userland module.
    this._dynamic = userland.dynamic
    if (this.nextConfigOutput === 'export') {
      if (this._dynamic === 'force-dynamic') {
        throw new Error(
          `export const dynamic = "force-dynamic" on page "${this.definition.pathname}" cannot be used with "output: export". See more info here: https://nextjs.org/docs/advanced-features/static-html-export`
        )
      } else if (!isStaticGenEnabled(userland) && userland['GET']) {
        throw new Error(
          `export const dynamic = "force-static"/export const revalidate not configured on route "${this.definition.pathname}" with "output: export". See more info here: https://nextjs.org/docs/advanced-features/static-html-export`
        )
      } else {
        this._dynamic = 'error'
      }
    }

    // Only mark loaded once all validation has succeeded so a failed
    // output:export check stays rejected on subsequent requests.
    this._userlandLoaded = true

    // We only warn in development after here, so return if we're not in
    // development.
    if (process.env.NODE_ENV === 'development') {
      // Print error in development if the exported handlers are in lowercase, only
      // uppercase handlers are supported.
      const lowercased = HTTP_METHODS.map((method) => method.toLowerCase())
      for (const method of lowercased) {
        if (method in userland) {
          Log.error(
            `Detected lowercase method '${method}' in '${
              this.resolvedPagePath
            }'. Export the uppercase '${method.toUpperCase()}' method name to fix this error.`
          )
        }
      }

      // Print error if the module exports a default handler, they must use named
      // exports for each HTTP method.
      if ('default' in userland) {
        Log.error(
          `Detected default export in '${this.resolvedPagePath}'. Export a named export for each HTTP method instead.`
        )
      }

      // If there is no methods exported by this module, then return a not found
      // response.
      if (!HTTP_METHODS.some((method) => method in userland)) {
        Log.error(
          `No HTTP methods exported in '${this.resolvedPagePath}'. Export a named export for each HTTP method.`
        )
      }
    }
  }

  /**
   * Returns the handler function for the given HTTP method.
   * Must be called after ensureUserland() has resolved so that _methods is
   * populated.
   */
  private resolveHandler(method: string): AppRouteHandlerFn {
    // Prevent RCE: only allow recognized HTTP methods.
    if (!isHTTPMethod(method)) return () => new Response(null, { status: 400 })

    return this._methods[method]
  }

  /**
   * Returns the handler for the given method using a live userland snapshot.
   * Used in Turbopack dev mode to pick up server HMR updates. The userland
   * is fetched synchronously via require() so no async overhead is added.
   */
  private resolveHandlerFromUserland(
    method: string,
    userland: AppRouteUserlandModule
  ): AppRouteHandlerFn {
    if (!isHTTPMethod(method)) return () => new Response(null, { status: 400 })
    return autoImplementMethods(userland)[method]
  }

  private resolvePendingRevalidations(
    workStore: WorkStore,
    requestStore: RequestStore,
    context: AppRouteRouteHandlerContext
  ): void {
    const maybeRevalidatesPromise =
      workStore.afterContext.executeRevalidations(workStore)

    if (maybeRevalidatesPromise !== false) {
      context.renderOpts.pendingWaitUntil = maybeRevalidatesPromise.finally(
        () => {
          if (process.env.NEXT_PRIVATE_DEBUG_CACHE) {
            console.log(
              'pending revalidates promise finished for:',
              requestStore.url.pathname + requestStore.url.search
            )
          }
        }
      )
    }
  }

  private handleHandlerError(
    err: unknown,
    actionStore: ActionStore,
    workStore: WorkStore,
    requestStore: RequestStore,
    context: AppRouteRouteHandlerContext
  ): Response {
    if (isRedirectError(err)) {
      const url = getURLFromRedirectError(err)
      if (!url) {
        throw new Error('Invariant: Unexpected redirect url format')
      }

      // We need to capture any headers that should be sent on the response.
      const headers = new Headers({ Location: url })

      // Let's append any cookies that were added by the cookie API.
      const mutableCookies = getAccessedMutableCookies(requestStore)
      if (mutableCookies) {
        appendMutableCookies(headers, mutableCookies)
      }

      this.resolvePendingRevalidations(workStore, requestStore, context)

      return new Response(null, {
        // If we're in an action, we want to use a 303 redirect as we don't
        // want the POST request to follow the redirect, as it could result in
        // erroneous re-submissions.
        status: actionStore.isAction
          ? RedirectStatusCode.SeeOther
          : getRedirectStatusCodeFromError(err),
        headers,
      })
    }

    if (isHTTPAccessFallbackError(err)) {
      const httpStatus = getAccessFallbackHTTPStatus(err)
      return new Response(null, { status: httpStatus })
    }

    throw err
  }

  private finalizeResponse(
    res: unknown,
    request: NextRequest,
    workStore: WorkStore,
    requestStore: RequestStore,
    prerenderStore: PrerenderStore | null,
    context: AppRouteRouteHandlerContext
  ): Response {
    if (!(res instanceof Response)) {
      const invalidType =
        res === null
          ? 'null'
          : res === undefined
            ? 'undefined'
            : typeof res === 'object'
              ? res.constructor?.name || 'object'
              : typeof res

      throw new Error(
        `No response is returned from route handler '${this.resolvedPagePath}'. ` +
          `Expected a Response object but received '${invalidType}' (method: ${request.method}, url: ${requestStore.url.pathname}). ` +
          `Ensure you return a \`Response\` or a \`NextResponse\` in all branches of your handler.`
      )
    }

    context.renderOpts.fetchMetrics = workStore.fetchMetrics
    this.resolvePendingRevalidations(workStore, requestStore, context)

    if (prerenderStore) {
      context.renderOpts.collectedTags = prerenderStore.tags?.join(',')
      context.renderOpts.collectedRevalidate = prerenderStore.revalidate
      context.renderOpts.collectedExpire = prerenderStore.expire
      context.renderOpts.collectedStale = prerenderStore.stale
    }

    // It's possible cookies were set in the handler, so we need to merge the
    // modified cookies and the returned response here. Avoid materializing the
    // lazy mutableCookies getter or cloning response headers when no cookies
    // were modified.
    const mutableCookies = getAccessedMutableCookies(requestStore)
    if (mutableCookies && getModifiedCookieValues(mutableCookies).length > 0) {
      const headers = new Headers(res.headers)
      if (appendMutableCookies(headers, mutableCookies)) {
        return new Response(res.body, {
          status: res.status,
          statusText: res.statusText,
          headers,
        })
      }
    }

    return res
  }

  private async prerenderToResponse(
    handler: AppRouteHandlerFn,
    actionStore: ActionStore,
    workStore: WorkStore,
    requestStore: RequestStore,
    implicitTags: ImplicitTags,
    request: NextRequest,
    context: AppRouteRouteHandlerContext
  ) {
    const cacheComponentsEnabled = !!context.renderOpts.cacheComponents

    // Patch the global fetch.
    if ((globalThis as Record<symbol, unknown>)[NEXT_PATCH_SYMBOL] !== true) {
      patchFetch(this._patchFetchOptions)
    }

    const handlerContext: AppRouteHandlerFnContext = {
      params: context.params
        ? createServerParamsForRoute(parsedUrlQueryToParams(context.params))
        : undefined,
    }

    let prerenderStore: PrerenderStore

    let res: unknown
    try {
      const userlandRevalidate = this.userland.revalidate
      const defaultRevalidate: number =
        // If the static generation store does not have a revalidate value
        // set, then we should set it the revalidate value from the userland
        // module or default to false.
        userlandRevalidate === false || userlandRevalidate === undefined
          ? INFINITE_CACHE
          : userlandRevalidate

      if (cacheComponentsEnabled) {
        // The prospective pass fills caches, including reads reached through
        // immediate callbacks. The final pass then runs the handler with fast
        // immediates before checking whether it completed. A returned Response
        // gets a separate native immediate deadline for body consumption.
        const prospectiveController = new AbortController()
        let prospectiveRenderIsDynamic = false
        const immediateTracker = new ImmediateTracker()
        const cacheSignal = new CacheSignal(immediateTracker)
        let dynamicTracking = createDynamicTrackingState(undefined)

        // TODO: Route handlers are never resumed, so it's counter-intuitive
        // to use an RDC here. However, we need the data cache to store cached
        // results in memory during the prospective prerender, so that they
        // can be retrieved during the final prerender within microtasks. This
        // is crucial when doing revalidations of a deployed route handler,
        // where the default cache handler does not do any in-memory caching.
        const prerenderResumeDataCache = createPrerenderResumeDataCache()

        const prospectiveRoutePrerenderStore: PrerenderStore = (prerenderStore =
          {
            type: 'prerender',
            phase: 'action',
            // This replicates prior behavior where rootParams is empty in routes
            // TODO we need to make this have the proper rootParams for this route
            rootParams: {},
            fallbackRouteParams: null,
            implicitTags,
            renderSignal: prospectiveController.signal,
            controller: prospectiveController,
            stagedRendering: null,
            cacheSignal,
            // During prospective render we don't use a controller
            // because we need to let all caches fill.
            dynamicTracking,
            revalidate: defaultRevalidate,
            expire: INFINITE_CACHE,
            stale: INFINITE_CACHE,
            tags: [...implicitTags.tags],
            resumeDataCache: prerenderResumeDataCache,
            hmrRefreshHash: undefined,
            varyParamsAccumulator: null,
            ensureStaticLevel: null,
            prerenderDataTracking: null,
            isFallbackUpgradeable: false,
          })

        let prospectiveResult
        try {
          prospectiveResult = this.workUnitAsyncStorage.run(
            prospectiveRoutePrerenderStore,
            runWithNativeImmediateTracking,
            immediateTracker,
            handler,
            request,
            handlerContext
          )
        } catch (err) {
          if (prospectiveController.signal.aborted) {
            // the route handler called an API which is always dynamic
            // there is no need to try again
            prospectiveRenderIsDynamic = true
          } else if (
            process.env.NEXT_DEBUG_BUILD ||
            process.env.__NEXT_VERBOSE_LOGGING
          ) {
            printDebugThrownValueForProspectiveRender(
              err,
              workStore.route,
              Phase.ProspectiveRender
            )
          }
        }
        if (
          typeof prospectiveResult === 'object' &&
          prospectiveResult !== null &&
          // TODO(as-any): pre-existing cast, not yet reviewed
          // eslint-disable-next-line @next/internal/no-as-any
          typeof (prospectiveResult as any).then === 'function'
        ) {
          // The handler returned a Thenable. We'll listen for rejections to determine
          // if the route is erroring for dynamic reasons.
          ;(prospectiveResult as Promise<unknown>).then(
            () => {},
            (err) => {
              if (prospectiveController.signal.aborted) {
                // the route handler called an API which is always dynamic
                // there is no need to try again
                prospectiveRenderIsDynamic = true
              } else if (process.env.NEXT_DEBUG_BUILD) {
                printDebugThrownValueForProspectiveRender(
                  err,
                  workStore.route,
                  Phase.ProspectiveRender
                )
              }
            }
          )
        }

        trackPendingModules(cacheSignal)
        await cacheSignal.cacheReady()

        // The handler may catch the prerender interruption and resolve
        // normally, but dynamic tracking still records the request access.
        const hasDynamicRequestAccess = dynamicTracking.dynamicAccesses.some(
          ({ expression }) =>
            expression.startsWith('nextUrl.') ||
            expression.startsWith('request.')
        )

        if (prospectiveRenderIsDynamic || hasDynamicRequestAccess) {
          // the route handler called an API which is always dynamic
          // there is no need to try again
          const dynamicReason = getFirstDynamicReason(dynamicTracking)
          if (dynamicReason) {
            throw new DynamicServerError(
              `Route ${workStore.route} couldn't be rendered statically because it used \`${dynamicReason}\`. See more info here: https://nextjs.org/docs/messages/dynamic-server-error`
            )
          } else {
            console.error(
              'Expected Next.js to keep track of reason for opting out of static rendering but one was not found. This is a bug in Next.js'
            )
            throw new DynamicServerError(
              `Route ${workStore.route} couldn't be rendered statically because it used a dynamic API. See more info here: https://nextjs.org/docs/messages/dynamic-server-error`
            )
          }
        }

        // TODO start passing this controller to the route handler. We should expose
        // it so the handler to abort inflight requests and other operations if we abort
        // the prerender.
        const finalController = new AbortController()
        dynamicTracking = createDynamicTrackingState(undefined)

        const finalRoutePrerenderStore: PrerenderStore = (prerenderStore = {
          type: 'prerender',
          phase: 'action',
          rootParams: {},
          fallbackRouteParams: null,
          implicitTags,
          renderSignal: finalController.signal,
          controller: finalController,
          stagedRendering: null,
          cacheSignal: null,
          dynamicTracking,
          revalidate: defaultRevalidate,
          expire: INFINITE_CACHE,
          stale: INFINITE_CACHE,
          tags: [...implicitTags.tags],
          resumeDataCache: prerenderResumeDataCache,
          hmrRefreshHash: undefined,
          varyParamsAccumulator: null,
          ensureStaticLevel: null,
          prerenderDataTracking: null,
          isFallbackUpgradeable: false,
        })

        const result: {
          status: 'pending-handler' | 'pending-body' | 'complete' | 'failed'
          value: unknown
        } = { status: 'pending-handler', value: undefined }
        const bodyWindow = createPromiseWithResolvers<void>()
        let bodyDeadline: NodeJS.Immediate | undefined
        let waitForBody = false

        function fail(error: unknown) {
          if (
            result.status === 'pending-handler' ||
            result.status === 'pending-body'
          ) {
            result.status = 'failed'
            result.value = error
          }
        }

        function abort() {
          // A handler can catch a synchronous dynamic-access error and return a
          // Response. Preserve that bailout before our own cleanup abort.
          if (finalController.signal.aborted && result.status !== 'failed') {
            result.status = 'failed'
            result.value = createCacheComponentsError(workStore.route)
          }
          finalController.abort()
        }

        try {
          await runInSequentialTasks(
            () => {
              void (async () => {
                try {
                  const response = await this.workUnitAsyncStorage.run(
                    finalRoutePrerenderStore,
                    handler,
                    request,
                    handlerContext
                  )
                  if (result.status !== 'pending-handler') {
                    return
                  }
                  if (!(response instanceof Response)) {
                    // Let finalizeResponse report invalid handler return
                    // values.
                    result.status = 'complete'
                    result.value = response
                    return
                  }

                  const init: ResponseInit = {
                    headers: response.headers,
                    status: response.status,
                    statusText: response.statusText,
                  }
                  if (response.body === null) {
                    result.value = new Response(null, init)
                    result.status = 'complete'
                    return
                  }

                  result.status = 'pending-body'
                  const pendingBody = response.arrayBuffer()

                  // Node's Blob reader can use a native immediate captured
                  // before the timer patch. Queue the deadline after starting
                  // consumption so that reader can finish its current turn.
                  bodyDeadline = unpatchedSetImmediate(() => {
                    try {
                      DANGEROUSLY_runPendingImmediatesAfterCurrentTask()
                      fail(createCacheComponentsError(workStore.route))
                      abort()
                    } catch (error) {
                      result.status = 'failed'
                      result.value = error
                    } finally {
                      unpatchedSetImmediate(() => {
                        try {
                          expectNoPendingImmediates()
                        } catch (error) {
                          result.status = 'failed'
                          result.value = error
                        }
                        bodyWindow.resolve()
                      })
                    }
                  })

                  const body = await pendingBody
                  if (result.status === 'pending-body') {
                    result.value = new Response(body, init)
                    result.status = 'complete'
                  }
                } catch (error) {
                  fail(error)
                }
              })()
            },
            () => {
              if (result.status === 'pending-handler') {
                fail(createCacheComponentsError(workStore.route))
              }
              if (
                result.status === 'pending-body' &&
                !finalController.signal.aborted
              ) {
                waitForBody = true
                return
              }

              if (bodyDeadline !== undefined) {
                clearImmediate(bodyDeadline)
              }
              abort()
            }
          )

          if (waitForBody) {
            await bodyWindow.promise
          }
        } catch (error) {
          fail(error)
          throw error
        } finally {
          if (bodyDeadline !== undefined) {
            clearImmediate(bodyDeadline)
          }
          finalController.abort()
        }

        if (result.status === 'failed') {
          throw result.value
        }
        res = result.value
      } else {
        prerenderStore = {
          type: 'prerender-legacy',
          phase: 'action',
          rootParams: {},
          implicitTags,
          revalidate: defaultRevalidate,
          expire: INFINITE_CACHE,
          stale: INFINITE_CACHE,
          tags: [...implicitTags.tags],
        }

        res = await workUnitAsyncStorage.run(
          prerenderStore,
          handler,
          request,
          handlerContext
        )
      }
    } catch (err) {
      return this.handleHandlerError(
        err,
        actionStore,
        workStore,
        requestStore,
        context
      )
    }

    return this.finalizeResponse(
      res,
      request,
      workStore,
      requestStore,
      prerenderStore,
      context
    )
  }

  private renderToResponseSyncOrAsync(
    handler: AppRouteHandlerFn,
    actionStore: ActionStore,
    workStore: WorkStore,
    requestStore: RequestStore,
    request: NextRequest,
    context: AppRouteRouteHandlerContext
  ): Response | Promise<Response> {
    // Patch the global fetch.
    if ((globalThis as Record<symbol, unknown>)[NEXT_PATCH_SYMBOL] !== true) {
      patchFetch(this._patchFetchOptions)
    }

    const handlerContext: AppRouteHandlerFnContext = {
      params: context.params
        ? process.env.NODE_ENV !== 'development' &&
          requestStore.type === 'request'
          ? Promise.resolve(parsedUrlQueryToParams(context.params))
          : createServerParamsForRoute(parsedUrlQueryToParams(context.params))
        : undefined,
    }

    let res: unknown
    let then: unknown
    try {
      res = handler(request, handlerContext)
      if (
        res !== null &&
        (typeof res === 'object' || typeof res === 'function')
      ) {
        then = (res as PromiseLike<unknown>).then
      }
    } catch (err) {
      return this.handleHandlerError(
        err,
        actionStore,
        workStore,
        requestStore,
        context
      )
    }

    if (typeof then === 'function') {
      // Assimilate foreign-realm Promises, Promise subclasses, and custom
      // thenables into a current-realm native Promise so downstream
      // `instanceof Promise` checks treat the result as asynchronous rather
      // than a synchronous invalid Response.
      const promise =
        res instanceof Promise &&
        res.constructor === Promise &&
        then === Promise.prototype.then
          ? Promise.resolve(res)
          : new Promise<unknown>((resolve, reject) => {
              ;(then as PromiseLike<unknown>['then']).call(res, resolve, reject)
            })
      return promise.then(
        (resolved) =>
          this.finalizeResponse(
            resolved,
            request,
            workStore,
            requestStore,
            null,
            context
          ),
        (err) =>
          this.handleHandlerError(
            err,
            actionStore,
            workStore,
            requestStore,
            context
          )
      )
    }

    return this.finalizeResponse(
      res,
      request,
      workStore,
      requestStore,
      null,
      context
    )
  }

  private async renderToResponse(
    handler: AppRouteHandlerFn,
    actionStore: ActionStore,
    workStore: WorkStore,
    requestStore: RequestStore,
    request: NextRequest,
    context: AppRouteRouteHandlerContext
  ): Promise<Response> {
    return this.renderToResponseSyncOrAsync(
      handler,
      actionStore,
      workStore,
      requestStore,
      request,
      context
    )
  }

  private prepareExecutionSync(
    req: NextRequest,
    context: AppRouteRouteHandlerContext
  ): PreparedAppRouteExecution {
    const rawLiveUserland = this._getUserland?.()
    const liveUserland =
      rawLiveUserland instanceof Promise
        ? undefined
        : (rawLiveUserland as AppRouteUserlandModule | undefined)

    const handler = liveUserland
      ? this.resolveHandlerFromUserland(req.method, liveUserland)
      : this.resolveHandler(req.method)

    const userland = liveUserland ?? this.userland

    // Add the fetchCache option to the renderOpts.
    context.renderOpts.fetchCache = userland.fetchCache

    const actionStore: ActionStore = {
      isAppRoute: true,
      isAction: getIsPossibleServerAction(req),
    }

    const reqUrl = context.requestUrl ?? req.nextUrl
    const pathname = reqUrl.pathname
    const page = this.definition.page
    const derivedPageTags = this._derivedPageTags
    const lazyImplicitTags = () =>
      getImplicitTagsSync(page, pathname, null, derivedPageTags)

    const requestStore = createRequestStoreForAPI(
      req,
      reqUrl,
      lazyImplicitTags,
      undefined,
      context.previewProps,
      context.renderOpts.hmrRefreshHash
    )

    return {
      handler,
      dynamic: liveUserland?.dynamic ?? this._dynamic,
      hasNonStaticMethods: liveUserland
        ? hasNonStaticMethods(liveUserland)
        : this._hasNonStaticMethods,
      actionStore,
      getImplicitTags: () => requestStore.implicitTags,
      requestStore,
    }
  }

  private async prepareExecution(
    req: NextRequest,
    context: AppRouteRouteHandlerContext
  ): Promise<PreparedAppRouteExecution> {
    markAppRouteRequestSource()

    // Ensure userland is fully loaded (handles async modules with top-level
    // await, where require() returns a Promise instead of the module).
    if (!this._userlandLoaded) {
      await this.ensureUserland()
    }

    return this.prepareExecutionSync(req, context)
  }

  private validateExecutionResponse(response: unknown): Response {
    // If the handler didn't return a valid response, then return the internal
    // error response.
    if (!(response instanceof Response)) {
      // TODO: validate the correct handling behavior, maybe log something?
      return new Response(null, { status: 500 })
    }

    if (
      (
        response as Response & {
          [NEXT_RESPONSE_NO_MIDDLEWARE_HEADERS]?: () => boolean
        }
      )[NEXT_RESPONSE_NO_MIDDLEWARE_HEADERS]?.()
    ) {
      return response
    }

    if (response.headers.has('x-middleware-rewrite')) {
      throw new Error(
        'NextResponse.rewrite() was used in a app route handler, this is not currently supported. Please remove the invocation to continue.'
      )
    }

    if (response.headers.get('x-middleware-next') === '1') {
      // TODO: move this error into the `NextResponse.next()` function.
      throw new Error(
        'NextResponse.next() was used in a app route handler, this is not supported. See here for more info: https://nextjs.org/docs/messages/next-response-next-in-app-route-handler'
      )
    }

    return response
  }

  private executeRequestSyncOrAsync(
    req: NextRequest,
    context: AppRouteRouteHandlerContext,
    prepared: PreparedAppRouteExecution,
    workStore: WorkStore,
    tracingActive: boolean
  ): Response | Promise<Response> {
    const { actionStore, handler, requestStore } = prepared

    const response = runWithRequestStores(
      actionStore,
      requestStore,
      workStore,
      () => {
        let request = req

        switch (prepared.dynamic) {
          case 'force-dynamic':
            workStore.forceDynamic = true
            break
          case 'force-static':
            workStore.forceStatic = true
            request = new Proxy(req, forceStaticRequestHandlers)
            break
          case 'error':
            workStore.dynamicShouldError = true
            break
          case undefined:
          case 'auto':
            request = proxyNextRequest(req)
            break
          default:
            prepared.dynamic satisfies never
        }

        if (!tracingActive) {
          return this.renderToResponseSyncOrAsync(
            handler,
            actionStore,
            workStore,
            requestStore,
            request,
            context
          )
        }

        const tracer = getTracer()
        const { pathname } = this.definition
        tracer.setRootSpanAttribute('next.route', pathname)

        return tracer.trace(
          AppRouteRouteHandlersSpan.runHandler,
          {
            spanName: `executing api route (app) ${pathname}`,
            attributes: {
              'next.route': pathname,
            },
          },
          () =>
            this.renderToResponse(
              handler,
              actionStore,
              workStore,
              requestStore,
              request,
              context
            )
        )
      }
    )

    if (response instanceof Promise) {
      return response.then((res) => this.validateExecutionResponse(res))
    }
    return this.validateExecutionResponse(response)
  }

  public handleSyncOrAsync(
    req: NextRequest,
    context: AppRouteRouteHandlerContext,
    tracingActive = false
  ): Response | Promise<Response> {
    if (!this._userlandLoaded) {
      return this.handle(req, context)
    }
    markAppRouteRequestSource()
    const prepared = this.prepareExecutionSync(req, context)
    const workStore = createWorkStore({
      page: this.definition.page,
      renderOpts: context.renderOpts,
      buildId: context.sharedContext.buildId,
      deploymentId: context.sharedContext.deploymentId,
      previouslyRevalidatedTags: [],
    })
    return this.executeRequestSyncOrAsync(
      req,
      context,
      prepared,
      workStore,
      tracingActive
    )
  }

  private async executeRequest(
    req: NextRequest,
    context: AppRouteRouteHandlerContext,
    prepared: PreparedAppRouteExecution,
    workStore: WorkStore
  ): Promise<Response> {
    return this.executeRequestSyncOrAsync(
      req,
      context,
      prepared,
      workStore,
      getTracer().isTracingActive()
    )
  }

  private async executePrerender(
    req: NextRequest,
    context: AppRouteRouteHandlerContext,
    prepared: PreparedAppRouteExecution,
    workStore: WorkStore
  ): Promise<Response> {
    const { actionStore, handler, requestStore } = prepared
    const implicitTags = prepared.getImplicitTags()

    // Run the handler with the request AsyncLocalStorage to inject the helper
    // support. We set this to `unknown` because the type is not known until
    // runtime when we do a instanceof check below.
    const response: unknown = await runWithRequestStores(
      actionStore,
      requestStore,
      workStore,
      () => {
        if (prepared.hasNonStaticMethods) {
          const err = new DynamicServerError(
            'Route is configured with methods that cannot be statically generated.'
          )
          workStore.dynamicUsageDescription = err.message
          workStore.dynamicUsageStack = err.stack
          throw err
        }

        let request = req

        switch (prepared.dynamic) {
          case 'force-dynamic': {
            workStore.forceDynamic = true
            const err = new DynamicServerError(
              'Route is configured with dynamic = error which cannot be statically generated.'
            )
            workStore.dynamicUsageDescription = err.message
            workStore.dynamicUsageStack = err.stack
            throw err
          }
          case 'force-static':
            workStore.forceStatic = true
            request = new Proxy(req, forceStaticRequestHandlers)
            break
          case 'error':
            workStore.dynamicShouldError = true
            request = new Proxy(req, ensureStaticRequestHandlers)
            break
          case undefined:
          case 'auto':
            request = proxyNextRequest(req)
            break
          default:
            prepared.dynamic satisfies never
        }

        const tracer = getTracer()
        const { pathname } = this.definition
        tracer.setRootSpanAttribute('next.route', pathname)

        return tracer.trace(
          AppRouteRouteHandlersSpan.runHandler,
          {
            spanName: `executing api route (app) ${pathname}`,
            attributes: {
              'next.route': pathname,
            },
          },
          () =>
            this.prerenderToResponse(
              handler,
              actionStore,
              workStore,
              requestStore,
              implicitTags,
              request,
              context
            )
        )
      }
    )

    return this.validateExecutionResponse(response)
  }

  public async handle(
    req: NextRequest,
    context: AppRouteRouteHandlerContext
  ): Promise<Response> {
    let prepared: PreparedAppRouteExecution
    if (this._userlandLoaded) {
      markAppRouteRequestSource()
      prepared = this.prepareExecutionSync(req, context)
    } else {
      prepared = await this.prepareExecution(req, context)
    }
    const workStore = createWorkStore({
      page: this.definition.page,
      renderOpts: context.renderOpts,
      buildId: context.sharedContext.buildId,
      deploymentId: context.sharedContext.deploymentId,
      previouslyRevalidatedTags: [],
    })

    return this.executeRequest(req, context, prepared, workStore)
  }

  public async prerender(
    req: NextRequest,
    context: AppRouteRouteHandlerContext
  ): Promise<Response> {
    const prepared = await this.prepareExecution(req, context)
    const workStore = createPrerenderWorkStore({
      page: this.definition.page,
      renderOpts: context.renderOpts,
      buildId: context.sharedContext.buildId,
      deploymentId: context.sharedContext.deploymentId,
      previouslyRevalidatedTags: [],
    })

    return this.executePrerender(req, context, prepared, workStore)
  }
}

export default AppRouteRouteModule

/**
 * Gets all the method names for handlers that are not considered static.
 *
 * @param handlers the handlers from the userland module
 * @returns the method names that are not considered static or false if all
 *          methods are static
 */
export function hasNonStaticMethods(handlers: AppRouteHandlers): boolean {
  if (
    // Order these by how common they are to be used
    handlers.POST ||
    handlers.PUT ||
    handlers.DELETE ||
    handlers.PATCH ||
    handlers.OPTIONS
  ) {
    return true
  }
  return false
}

// These symbols will be used to stash cached values on Proxied requests without requiring
// additional closures or storage such as WeakMaps.
const nextURLSymbol = Symbol('nextUrl')
const requestCloneSymbol = Symbol('clone')
const urlCloneSymbol = Symbol('clone')
const searchParamsSymbol = Symbol('searchParams')
const hrefSymbol = Symbol('href')
const toStringSymbol = Symbol('toString')
const headersSymbol = Symbol('headers')
const cookiesSymbol = Symbol('cookies')

type RequestSymbolTarget = {
  [headersSymbol]?: Headers
  [cookiesSymbol]?: RequestCookies | ReadonlyRequestCookies
  [nextURLSymbol]?: NextURL
  [requestCloneSymbol]?: () => NextRequest
}

type UrlSymbolTarget = {
  [searchParamsSymbol]?: URLSearchParams
  [hrefSymbol]?: string
  [toStringSymbol]?: () => string
  [urlCloneSymbol]?: () => NextURL
}

/**
 * The general technique with these proxy handlers is to prioritize keeping them static
 * by stashing computed values on the Proxy itself. This is safe because the Proxy is
 * inaccessible to the consumer since all operations are forwarded
 */
const forceStaticRequestHandlers = {
  get(
    target: NextRequest & RequestSymbolTarget,
    prop: string | symbol,
    receiver: any
  ): unknown {
    switch (prop) {
      case 'headers':
        return (
          target[headersSymbol] ||
          (target[headersSymbol] = HeadersAdapter.seal(new Headers({})))
        )
      case 'cookies':
        return (
          target[cookiesSymbol] ||
          (target[cookiesSymbol] = RequestCookiesAdapter.seal(
            new RequestCookies(new Headers({}))
          ))
        )
      case 'nextUrl':
        return (
          target[nextURLSymbol] ||
          (target[nextURLSymbol] = new Proxy(
            target.nextUrl,
            forceStaticNextUrlHandlers
          ))
        )
      case 'url':
        // we don't need to separately cache this we can just read the nextUrl
        // and return the href since we know it will have been stripped of any
        // dynamic parts. We access via the receiver to trigger the get trap
        return receiver.nextUrl.href
      case 'geo':
      case 'ip':
        return undefined
      case 'clone':
        return (
          target[requestCloneSymbol] ||
          (target[requestCloneSymbol] = () =>
            new Proxy(
              // This is vaguely unsafe but it's required since NextRequest does not implement
              // clone. The reason we might expect this to work in this context is the Proxy will
              // respond with static-amenable values anyway somewhat restoring the interface.
              // @TODO we need to rethink NextRequest and NextURL because they are not sufficientlly
              // sophisticated to adequately represent themselves in all contexts. A better approach is
              // to probably embed the static generation logic into the class itself removing the need
              // for any kind of proxying
              target.clone() as NextRequest,
              forceStaticRequestHandlers
            ))
        )
      default:
        return ReflectAdapter.get(target, prop, receiver)
    }
  },
  // We don't need to proxy set because all the properties we proxy are ready only
  // and will be ignored
}

const forceStaticNextUrlHandlers = {
  get(
    target: NextURL & UrlSymbolTarget,
    prop: string | symbol,
    receiver: any
  ): unknown {
    switch (prop) {
      // URL properties
      case 'search':
        return ''
      case 'searchParams':
        return (
          target[searchParamsSymbol] ||
          (target[searchParamsSymbol] = new URLSearchParams())
        )
      case 'href':
        return (
          target[hrefSymbol] ||
          (target[hrefSymbol] = cleanURL(target.href).href)
        )
      case 'toJSON':
      case 'toString':
        return (
          target[toStringSymbol] ||
          (target[toStringSymbol] = () => receiver.href)
        )

      // NextUrl properties
      case 'url':
        // Currently nextURL does not expose url but our Docs indicate that it is an available property
        // I am forcing this to undefined here to avoid accidentally exposing a dynamic value later if
        // the underlying nextURL ends up adding this property
        return undefined
      case 'clone':
        return (
          target[urlCloneSymbol] ||
          (target[urlCloneSymbol] = () =>
            new Proxy(target.clone(), forceStaticNextUrlHandlers))
        )
      default:
        return ReflectAdapter.get(target, prop, receiver)
    }
  },
}

const dynamicNextUrlHandlers = {
  get(
    target: NextURL & UrlSymbolTarget,
    prop: string | symbol,
    receiver: any
  ): unknown {
    switch (prop) {
      case 'search':
      case 'searchParams':
      case 'url':
      case 'href':
      case 'toJSON':
      case 'toString':
      case 'origin': {
        const workUnitStore = workUnitAsyncStorage.getStore()
        trackDynamic(workUnitStore, `nextUrl.${prop}`)
        return ReflectAdapter.get(target, prop, receiver)
      }
      case 'clone':
        return (
          target[urlCloneSymbol] ||
          (target[urlCloneSymbol] = () =>
            new Proxy(target.clone(), dynamicNextUrlHandlers))
        )
      default:
        return ReflectAdapter.get(target, prop, receiver)
    }
  },
}

const dynamicNextRequestHandlers = {
  get(
    target: NextRequest & RequestSymbolTarget,
    prop: string | symbol
  ): unknown {
    switch (prop) {
      case 'nextUrl':
        return (
          target[nextURLSymbol] ||
          (target[nextURLSymbol] = new Proxy(
            target.nextUrl,
            dynamicNextUrlHandlers
          ))
        )
      case 'headers':
      case 'cookies':
      case 'url':
      case 'body':
      case 'blob':
      case 'json':
      case 'text':
      case 'arrayBuffer':
      case 'formData': {
        const workUnitStore = workUnitAsyncStorage.getStore()
        trackDynamic(workUnitStore, `request.${prop}`)
        // The receiver arg is intentionally the same as the target to fix an issue with
        // edge runtime, where attempting to access internal slots with the wrong `this` context
        // results in an error.
        return ReflectAdapter.get(target, prop, target)
      }
      case 'clone':
        return (
          target[requestCloneSymbol] ||
          (target[requestCloneSymbol] = () =>
            new Proxy(
              // This is vaguely unsafe but it's required since NextRequest does not implement
              // clone. The reason we might expect this to work in this context is the Proxy will
              // respond with static-amenable values anyway somewhat restoring the interface.
              // @TODO we need to rethink NextRequest and NextURL because they are not sufficientlly
              // sophisticated to adequately represent themselves in all contexts. A better approach is
              // to probably embed the static generation logic into the class itself removing the need
              // for any kind of proxying
              target.clone() as NextRequest,
              dynamicNextRequestHandlers
            ))
        )
      default:
        // The receiver arg is intentionally the same as the target to fix an issue with
        // edge runtime, where attempting to access internal slots with the wrong `this` context
        // results in an error.
        return ReflectAdapter.get(target, prop, target)
    }
  },
  // We don't need to proxy set because all the properties we proxy are ready only
  // and will be ignored
}

function proxyNextRequest(request: NextRequest) {
  return new Proxy(request, dynamicNextRequestHandlers)
}

const ensureStaticRequestHandlers = {
  get(
    target: NextRequest & RequestSymbolTarget,
    prop: string | symbol,
    receiver: any
  ): unknown {
    switch (prop) {
      case 'nextUrl':
        return (
          target[nextURLSymbol] ||
          (target[nextURLSymbol] = new Proxy(
            target.nextUrl,
            ensureStaticNextUrlHandlers
          ))
        )
      case 'headers':
      case 'cookies':
      case 'url':
      case 'body':
      case 'blob':
      case 'json':
      case 'text':
      case 'arrayBuffer':
      case 'formData':
        throw new StaticGenBailoutError(
          `Route ${target.nextUrl.pathname} with \`dynamic = "error"\` couldn't be rendered statically because it used \`request.${prop}\`.`
        )
      case 'clone':
        return (
          target[requestCloneSymbol] ||
          (target[requestCloneSymbol] = () =>
            new Proxy(
              // This is vaguely unsafe but it's required since NextRequest does not implement
              // clone. The reason we might expect this to work in this context is the Proxy will
              // respond with static-amenable values anyway somewhat restoring the interface.
              // @TODO we need to rethink NextRequest and NextURL because they are not sufficientlly
              // sophisticated to adequately represent themselves in all contexts. A better approach is
              // to probably embed the static generation logic into the class itself removing the need
              // for any kind of proxying
              target.clone() as NextRequest,
              ensureStaticRequestHandlers
            ))
        )
      default:
        return ReflectAdapter.get(target, prop, receiver)
    }
  },
  // We don't need to proxy set because all the properties we proxy are ready only
  // and will be ignored
}

const ensureStaticNextUrlHandlers = {
  get(
    target: NextURL & UrlSymbolTarget,
    prop: string | symbol,
    receiver: any
  ): unknown {
    switch (prop) {
      case 'search':
      case 'searchParams':
      case 'url':
      case 'href':
      case 'toJSON':
      case 'toString':
      case 'origin':
        throw new StaticGenBailoutError(
          `Route ${target.pathname} with \`dynamic = "error"\` couldn't be rendered statically because it used \`nextUrl.${prop}\`.`
        )
      case 'clone':
        return (
          target[urlCloneSymbol] ||
          (target[urlCloneSymbol] = () =>
            new Proxy(target.clone(), ensureStaticNextUrlHandlers))
        )
      default:
        return ReflectAdapter.get(target, prop, receiver)
    }
  },
}

function createCacheComponentsError(route: string) {
  return new DynamicServerError(
    `Route ${route} couldn't be rendered statically because it used IO that was not cached. See more info here: https://nextjs.org/docs/messages/cache-components`
  )
}

function trackDynamic(
  workUnitStore: undefined | WorkUnitStore,
  expression: string
): void {
  if (workUnitStore) {
    switch (workUnitStore.type) {
      case 'request':
      case 'build-time-generator':
        break
      case 'cache':
      case 'private-cache': {
        const store = workAsyncStorage.getStore()
        // TODO: Should we allow reading cookies and search params from the
        // request for private caches in route handlers?
        throw createRouteHandlerRequestInUseCacheError(
          store?.route ?? '',
          expression
        )
      }
      case 'unstable-cache': {
        const store = workAsyncStorage.getStore()
        throw createRouteHandlerRequestInUnstableCacheError(
          store?.route ?? '',
          expression
        )
      }
      case 'prerender': {
        const store = workAsyncStorage.getStore()
        const route = store?.route ?? ''
        const error = new Error(
          `Route ${route} used ${expression} without first calling \`await connection()\`. See more info here: https://nextjs.org/docs/messages/next-prerender-sync-request`
        )
        return abortAndThrowOnSynchronousRequestDataAccess(
          route,
          expression,
          error,
          workUnitStore
        )
      }
      case 'prerender-client':
      case 'validation-client':
        throw new InvariantError(
          'A client prerender store should not be used for a route handler.'
        )
      case 'prerender-runtime':
        throw new InvariantError(
          'A runtime prerender store should not be used for a route handler.'
        )
      case 'prerender-legacy': {
        workUnitStore.revalidate = 0

        const store = workAsyncStorage.getStore()
        const route = store?.route ?? ''
        const err = new DynamicServerError(
          `Route ${route} couldn't be rendered statically because it used \`${expression}\`. See more info here: https://nextjs.org/docs/messages/dynamic-server-error`
        )
        if (store) {
          store.dynamicUsageDescription = expression
          store.dynamicUsageStack = err.stack
        }

        throw err
      }
      default:
        workUnitStore satisfies never
    }
  }
}
