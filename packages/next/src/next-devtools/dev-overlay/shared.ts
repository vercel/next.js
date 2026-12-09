import type { RuntimeErrorMetadata } from '../../server/dev/hot-reloader-types'
import { useReducer } from 'react'

import type { FlightRouterState } from '../../shared/lib/app-router-types'
import type { VersionInfo } from '../../server/dev/parse-version-info'
import type {
  SupportedErrorEvent,
  RuntimeErrorEvent,
} from './container/runtime-error/render-error'
import type { DebugInfo } from '../shared/types'
import type { DevIndicatorServerState } from '../../server/dev/dev-indicator-server-state'
import { parseStack } from '../../server/lib/parse-stack'
import { isConsoleError } from '../shared/console-error'
import type { CacheIndicatorState } from './cache-indicator'
import {
  MAX_LIVE_COMPLETED_REQUEST_INSIGHTS,
  MAX_REQUEST_INSIGHT_SPANS,
  type RequestInsight,
  type RequestInsightDelta,
  type RequestInsightWindowDelta,
  type RequestInsightsSnapshot,
} from '../shared/request-insights'
import { getLatestPageRequestIds } from '../shared/request-insights-summary'
import { readInstantNavCookieState } from './components/instant-navs/instant-nav-cookie'
import { isBlockingRouteInNavError } from './container/errors'
import { isDynamicRoute } from '../../shared/lib/router/utils/is-dynamic'
import { getRouteRegex } from '../../shared/lib/router/utils/route-regex'

export type DevToolsConfig = {
  theme?: 'light' | 'dark' | 'system'
  disableDevIndicator?: boolean
  devToolsPosition?: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'
  devToolsPanelPosition?: Record<
    string,
    'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'
  >
  devToolsPanelSize?: Record<string, { width: number; height: number }>
  scale?: number
  requestInsights?: {
    showInternal?: boolean
    verbose?: boolean
  }
}

export type Corners = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'
export type DevToolsIndicatorPosition = Corners

const BASE_SIZE = 16

export const NEXT_DEV_TOOLS_SCALE = {
  Small: BASE_SIZE / 14,
  Medium: BASE_SIZE / 16,
  Large: BASE_SIZE / 18,
}

export type DevToolsScale =
  (typeof NEXT_DEV_TOOLS_SCALE)[keyof typeof NEXT_DEV_TOOLS_SCALE]

type FastRefreshState =
  /** No refresh in progress. */
  | { type: 'idle' }
  /** The refresh process has been triggered, but the new code has not been executed yet. */
  | { type: 'pending'; errors: readonly SupportedErrorEvent[] }

export interface OverlayState {
  readonly nextId: number
  readonly buildError: string | null
  readonly errors: readonly SupportedErrorEvent[]
  readonly refreshState: FastRefreshState
  readonly versionInfo: VersionInfo
  readonly notFound: boolean
  readonly buildingIndicator: boolean
  readonly renderingIndicator: boolean
  readonly cacheIndicator: CacheIndicatorState
  readonly staticIndicator: 'pending' | 'static' | 'dynamic' | 'disabled'
  readonly showIndicator: boolean
  readonly disableDevIndicator: boolean
  readonly devIndicatorHideVersion: number
  readonly debugInfo: DebugInfo
  readonly routerType: 'pages' | 'app'
  /** This flag is used to handle the Error Overlay state in the "old" overlay.
   *  In the DevTools panel, this value will used for the "Error Overlay Mode"
   *  which is viewing the "Issues Tab" as a fullscreen.
   */
  readonly isErrorOverlayOpen: boolean
  readonly devToolsPosition: Corners
  readonly devToolsPanelPosition: Readonly<Record<DevtoolsPanelName, Corners>>
  readonly devToolsPanelSize: Readonly<
    Record<DevtoolsPanelName, { width: number; height: number }>
  >
  readonly scale: number
  readonly page: string
  readonly tree: FlightRouterState | null
  readonly theme: 'light' | 'dark' | 'system'
  readonly instantNavs: boolean
  readonly requestInsights: readonly RequestInsight[]
  readonly requestInsightsConfig: Readonly<{
    showInternal: boolean
    verbose: boolean
  }>
  readonly hasVulnerabilityInsight: boolean
  /** Tab the error overlay should show when it was opened for a specific
   *  diagnostic type (the Issues or Insights badge/menu entries). */
  readonly errorOverlayTab: ErrorOverlayTab | null
}
export type ErrorOverlayTab = 'errors' | 'instant'
type DevtoolsPanelName = string
export type OverlayDispatch = React.Dispatch<DispatcherEvent>

export const ACTION_CACHE_INDICATOR = 'cache-indicator'
export const ACTION_STATIC_INDICATOR = 'static-indicator'
export const ACTION_BUILD_OK = 'build-ok'
export const ACTION_BUILD_ERROR = 'build-error'
export const ACTION_BEFORE_REFRESH = 'before-fast-refresh'
export const ACTION_REFRESH = 'fast-refresh'
export const ACTION_VERSION_INFO = 'version-info'
export const ACTION_UNHANDLED_ERROR = 'unhandled-error'
export const ACTION_UNHANDLED_REJECTION = 'unhandled-rejection'
export const ACTION_DEBUG_INFO = 'debug-info'
export const ACTION_DEV_INDICATOR = 'dev-indicator'
export const ACTION_DEV_INDICATOR_SET = 'dev-indicator-disable'

export const ACTION_ERROR_OVERLAY_OPEN = 'error-overlay-open'
export const ACTION_ERROR_OVERLAY_CLOSE = 'error-overlay-close'
export const ACTION_ERROR_OVERLAY_TOGGLE = 'error-overlay-toggle'

export const ACTION_BUILDING_INDICATOR_SHOW = 'building-indicator-show'
export const ACTION_BUILDING_INDICATOR_HIDE = 'building-indicator-hide'
export const ACTION_RENDERING_INDICATOR_SHOW = 'rendering-indicator-show'
export const ACTION_RENDERING_INDICATOR_HIDE = 'rendering-indicator-hide'

export const ACTION_DEVTOOLS_POSITION = 'devtools-position'
export const ACTION_DEVTOOLS_PANEL_POSITION = 'devtools-panel-position'
export const ACTION_DEVTOOLS_SCALE = 'devtools-scale'

export const ACTION_DEVTOOLS_CONFIG = 'devtools-config'
export const ACTION_INSTANT_NAVS_TOGGLE = 'instant-navs-toggle'
export const ACTION_INSTANT_NAVS_RESET = 'instant-navs-reset'
export const ACTION_INSTANT_ERRORS_CLEAR = 'instant-errors-clear'
export const ACTION_REQUEST_INSIGHTS_SNAPSHOT = 'request-insights-snapshot'
export const ACTION_VULNERABILITY_INSIGHT = 'vulnerability-insight'

type LiveRequestInsight = RequestInsight & { spanWindowStart?: number }

function isValidOffset(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}

export function isValidRequestInsightsSnapshot(
  snapshot: { requests: LiveRequestInsight[] },
  requireWindow = false
): boolean {
  return (
    snapshot != null &&
    Array.isArray(snapshot.requests) &&
    snapshot.requests.every(
      (request: LiveRequestInsight) =>
        request != null &&
        typeof request.requestId === 'string' &&
        Array.isArray(request.fetches) &&
        Array.isArray(request.spans) &&
        (request.spanWindowStart === undefined
          ? !requireWindow && !('spanWindowStart' in request)
          : isValidOffset(request.spanWindowStart) &&
            isValidOffset(request.spanWindowStart + request.spans.length) &&
            request.spans.length <= MAX_REQUEST_INSIGHT_SPANS)
    )
  )
}

// Null means an authoritative snapshot is needed. Never fill a gap with records
// from some other absolute position.
export function updateRequestInsights(
  currentRequests: readonly LiveRequestInsight[],
  update: RequestInsight | RequestInsightDelta | RequestInsightWindowDelta
): LiveRequestInsight[] | null {
  if (update == null || typeof update.requestId !== 'string') return null
  const index = currentRequests.findIndex(
    (request) => request.requestId === update.requestId
  )
  const previous = currentRequests[index]
  let insight: LiveRequestInsight
  if ('spanOffset' in update) {
    const { spanOffset, fetchOffset, ...metadata } = update
    const window = 'spanWindowStart' in update ? update : undefined
    const windowStart = window ? window.spanWindowStart : 0
    if (
      !Array.isArray(update.spans) ||
      !Array.isArray(update.fetches) ||
      !isValidOffset(spanOffset) ||
      !isValidOffset(fetchOffset) ||
      !isValidOffset(windowStart) ||
      spanOffset < windowStart ||
      !isValidOffset(spanOffset + update.spans.length) ||
      !isValidOffset(fetchOffset + update.fetches.length) ||
      (window !== undefined &&
        (spanOffset + update.spans.length - windowStart >
          MAX_REQUEST_INSIGHT_SPANS ||
          ('reset' in window &&
            (window.reset !== true ||
              spanOffset !== windowStart ||
              fetchOffset !== 0))))
    ) {
      return null
    }

    if (
      !window &&
      (previous?.spanWindowStart !== undefined ||
        (update.omittedSpans ?? 0) > 0 ||
        (previous?.omittedSpans ?? 0) > 0)
    ) {
      // A legacy omission count cannot establish the absolute span position.
      return null
    }
    const previousStart = previous?.spanWindowStart ?? 0
    if (windowStart < previousStart) return [...currentRequests]

    let spans = previous?.spans ?? []
    let fetches = previous?.fetches ?? []
    let spanEnd = previousStart + spans.length
    const mustReset =
      spanEnd < spanOffset ||
      fetches.length < fetchOffset ||
      (window !== undefined &&
        previous !== undefined &&
        previous.spanWindowStart === undefined)
    if (mustReset) {
      if (
        !window?.reset &&
        (previous || spanOffset !== windowStart || fetchOffset !== 0)
      )
        return null
      spans = []
      fetches = []
      spanEnd = windowStart
    }

    // A replay behind a newer snapshot or batch cannot replace its metadata.
    const updateEnd = spanOffset + update.spans.length
    const updateFetchEnd = fetchOffset + update.fetches.length
    if (
      !mustReset &&
      windowStart === previousStart &&
      updateEnd <= spanEnd &&
      updateFetchEnd <= fetches.length &&
      (updateEnd < spanEnd || updateFetchEnd < fetches.length)
    ) {
      return [...currentRequests]
    }

    const addedSpans = update.spans.slice(spanEnd - spanOffset)
    const addedFetches = update.fetches.slice(fetches.length - fetchOffset)
    const keptSpans =
      windowStart > previousStart && spans.length > 0
        ? spans.slice(windowStart - previousStart)
        : spans
    if (
      keptSpans.length + addedSpans.length > MAX_REQUEST_INSIGHT_SPANS &&
      window
    )
      return null
    const { reset: _reset, ...request } = metadata as typeof metadata & {
      reset?: true
    }
    insight = {
      ...request,
      completedAt: previous?.completedAt ?? update.completedAt,
      status: previous?.status === 'error' ? 'error' : update.status,
      spans: addedSpans.length > 0 ? [...keptSpans, ...addedSpans] : keptSpans,
      fetches:
        addedFetches.length > 0 ? [...fetches, ...addedFetches] : fetches,
    }
  } else {
    insight = update
  }
  const requests = [...currentRequests]
  if (index === -1) {
    requests.push(insight)
  } else if (
    previous.completedAt === undefined &&
    insight.completedAt !== undefined
  ) {
    requests.splice(index, 1)
    requests.push(insight)
  } else {
    requests[index] = insight
  }

  const completed = requests.filter(
    (request) => request.completedAt !== undefined
  )
  let excess = completed.length - MAX_LIVE_COMPLETED_REQUEST_INSIGHTS
  if (excess <= 0) {
    return requests
  }

  const retained = getLatestPageRequestIds(completed)
  return requests.filter((request) => {
    if (request.completedAt === undefined || excess <= 0) return true
    if (retained.has(request.requestId)) return true
    excess--
    return false
  })
}

export const STORAGE_KEY_PANEL_POSITION_PREFIX =
  '__nextjs-dev-tools-panel-position'
export const STORE_KEY_PANEL_SIZE_PREFIX = '__nextjs-dev-tools-panel-size'
export const STORE_KEY_SHARED_PANEL_SIZE =
  '__nextjs-dev-tools-shared-panel-size'
export const STORE_KEY_SHARED_PANEL_LOCATION =
  '__nextjs-dev-tools-shared-panel-location'

export const ACTION_DEVTOOL_UPDATE_ROUTE_STATE =
  'segment-explorer-update-route-state'

interface CacheIndicatorAction {
  type: typeof ACTION_CACHE_INDICATOR
  cacheIndicator: CacheIndicatorState
}

interface StaticIndicatorAction {
  type: typeof ACTION_STATIC_INDICATOR
  staticIndicator: 'pending' | 'static' | 'dynamic' | 'disabled'
}

interface BuildOkAction {
  type: typeof ACTION_BUILD_OK
}
interface BuildErrorAction {
  type: typeof ACTION_BUILD_ERROR
  message: string
}
interface BeforeFastRefreshAction {
  type: typeof ACTION_BEFORE_REFRESH
}
interface FastRefreshAction {
  type: typeof ACTION_REFRESH
}

interface UnhandledErrorAction {
  type: typeof ACTION_UNHANDLED_ERROR
  reason: Error
  metadata?: RuntimeErrorMetadata
}
interface UnhandledRejectionAction {
  type: typeof ACTION_UNHANDLED_REJECTION
  reason: Error
  metadata?: RuntimeErrorMetadata
}

interface DebugInfoAction {
  type: typeof ACTION_DEBUG_INFO
  debugInfo: any
}

interface VersionInfoAction {
  type: typeof ACTION_VERSION_INFO
  versionInfo: VersionInfo
}

interface DevIndicatorAction {
  type: typeof ACTION_DEV_INDICATOR
  devIndicator: DevIndicatorServerState
}

interface DevIndicatorSetAction {
  type: typeof ACTION_DEV_INDICATOR_SET
  disabled: boolean
}

interface ErrorOverlayOpenAction {
  type: typeof ACTION_ERROR_OVERLAY_OPEN
  tab: ErrorOverlayTab
}
interface ErrorOverlayCloseAction {
  type: typeof ACTION_ERROR_OVERLAY_CLOSE
}
interface ErrorOverlayToggleAction {
  type: typeof ACTION_ERROR_OVERLAY_TOGGLE
}

interface BuildingIndicatorShowAction {
  type: typeof ACTION_BUILDING_INDICATOR_SHOW
}
interface BuildingIndicatorHideAction {
  type: typeof ACTION_BUILDING_INDICATOR_HIDE
}

interface RenderingIndicatorShowAction {
  type: typeof ACTION_RENDERING_INDICATOR_SHOW
}
interface RenderingIndicatorHideAction {
  type: typeof ACTION_RENDERING_INDICATOR_HIDE
}

interface DevToolsIndicatorPositionAction {
  type: typeof ACTION_DEVTOOLS_POSITION
  devToolsPosition: Corners
}

interface DevToolsPanelPositionAction {
  type: typeof ACTION_DEVTOOLS_PANEL_POSITION
  key: string
  devToolsPanelPosition: Corners
}

interface DevToolsScaleAction {
  type: typeof ACTION_DEVTOOLS_SCALE
  scale: number
}

interface DevToolUpdateRouteStateAction {
  type: typeof ACTION_DEVTOOL_UPDATE_ROUTE_STATE
  page: string
  tree: FlightRouterState | null
}

interface DevToolsConfigAction {
  type: typeof ACTION_DEVTOOLS_CONFIG
  devToolsConfig: DevToolsConfig
}

interface CacheOnlyToggleAction {
  type: typeof ACTION_INSTANT_NAVS_TOGGLE
}

interface InstantNavResetAction {
  type: typeof ACTION_INSTANT_NAVS_RESET
}

interface InstantErrorsClearAction {
  type: typeof ACTION_INSTANT_ERRORS_CLEAR
  currentPath: string
}

interface RequestInsightsSnapshotAction {
  type: typeof ACTION_REQUEST_INSIGHTS_SNAPSHOT
  snapshot: RequestInsightsSnapshot
}

interface VulnerabilityInsightAction {
  type: typeof ACTION_VULNERABILITY_INSIGHT
  hasVulnerabilityInsight: boolean
}

export type DispatcherEvent =
  | BuildOkAction
  | BuildErrorAction
  | BeforeFastRefreshAction
  | FastRefreshAction
  | UnhandledErrorAction
  | UnhandledRejectionAction
  | VersionInfoAction
  | CacheIndicatorAction
  | StaticIndicatorAction
  | DebugInfoAction
  | DevIndicatorAction
  | ErrorOverlayOpenAction
  | ErrorOverlayCloseAction
  | ErrorOverlayToggleAction
  | BuildingIndicatorShowAction
  | BuildingIndicatorHideAction
  | RenderingIndicatorShowAction
  | RenderingIndicatorHideAction
  | DevToolsIndicatorPositionAction
  | DevToolsPanelPositionAction
  | DevToolsScaleAction
  | DevToolUpdateRouteStateAction
  | DevIndicatorSetAction
  | DevToolsConfigAction
  | CacheOnlyToggleAction
  | InstantNavResetAction
  | InstantErrorsClearAction
  | RequestInsightsSnapshotAction
  | VulnerabilityInsightAction

const REACT_ERROR_STACK_BOTTOM_FRAME_REGEX =
  // 1st group: new frame + v8
  // 2nd group: new frame + SpiderMonkey, JavaScriptCore
  // 3rd group: old frame + v8
  // 4th group: old frame + SpiderMonkey, JavaScriptCore
  /\s+(at Object\.react_stack_bottom_frame.*)|(react_stack_bottom_frame@.*)|(at react-stack-bottom-frame.*)|(react-stack-bottom-frame@.*)/

// React calls user code starting from a special stack frame.
// The basic stack will be different if the same error location is hit again
// due to StrictMode.
// This gets only the stack after React which is unaffected by StrictMode.
function getStackIgnoringStrictMode(stack: string | undefined) {
  return stack?.split(REACT_ERROR_STACK_BOTTOM_FRAME_REGEX)[0]
}

export function getInstantErrorRoute(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null
  const message = (error as Error).message
  if (typeof message !== 'string') return null
  if (!isBlockingRouteInNavError(message)) return null
  const prefixMatch = /^Route "([^"]+)":/.exec(message)
  return prefixMatch ? prefixMatch[1] : null
}

// The route stored on an instant error is the route *template* from
// `workStore.route` (e.g. `/foo/[slug]`), but the page we track in dev
// overlay state is the resolved URL (e.g. `/foo/123`). For dynamic routes
// we compile the template to a regex so the clear-on-nav reducer keeps
// errors whose template matches the page the user just landed on.
export function routeTemplateMatchesPath(
  template: string,
  path: string
): boolean {
  if (template === path) return true
  if (!isDynamicRoute(template)) return false
  return getRouteRegex(template).re.test(path)
}

const shouldDisableDevIndicator =
  process.env.__NEXT_DEV_INDICATOR?.toString() === 'false'

const devToolsInitialPositionFromNextConfig = (process.env
  .__NEXT_DEV_INDICATOR_POSITION ?? 'bottom-left') as Corners

const hasInstantNavsCookie =
  !!process.env.__NEXT_INSTANT_NAV_TOGGLE &&
  readInstantNavCookieState() !== null

export const INITIAL_OVERLAY_STATE: Omit<
  OverlayState,
  'isErrorOverlayOpen' | 'routerType'
> = {
  nextId: 1,
  buildError: null,
  errors: [],
  notFound: false,
  renderingIndicator: false,
  cacheIndicator: 'disabled',
  staticIndicator: 'disabled',
  /*
    This is set to `true` when we can reliably know
    whether the indicator is in disabled state or not.
    Otherwise the surface would flicker because the disabled flag loads from the config.
  */
  // When instant nav is active, show the indicator immediately so the user
  // can toggle it off. Normally this is set to true by the HMR connection,
  // but the HMR WebSocket is only created during hydration.
  showIndicator: hasInstantNavsCookie,
  disableDevIndicator: false,
  devIndicatorHideVersion: 0,
  buildingIndicator: false,
  refreshState: { type: 'idle' },
  versionInfo: { installed: '0.0.0', staleness: 'unknown' },
  debugInfo: { devtoolsFrontendUrl: undefined },
  devToolsPosition: devToolsInitialPositionFromNextConfig,
  devToolsPanelPosition: {
    [STORE_KEY_SHARED_PANEL_LOCATION]: devToolsInitialPositionFromNextConfig,
  },
  devToolsPanelSize: {},
  scale: NEXT_DEV_TOOLS_SCALE.Medium,
  page: '',
  tree: null,
  theme: 'system',
  instantNavs: hasInstantNavsCookie,
  requestInsights: [],
  requestInsightsConfig: { showInternal: false, verbose: false },
  hasVulnerabilityInsight: false,
  errorOverlayTab: null,
}

function getInitialState(
  routerType: 'pages' | 'app',
  enableCacheIndicator: boolean
): OverlayState & { routerType: 'pages' | 'app' } {
  return {
    ...INITIAL_OVERLAY_STATE,
    // Pages Router only listenes to thrown errors which
    // always open the overlay.
    // TODO: Should be the same default as App Router once we surface console.error in Pages Router.
    isErrorOverlayOpen: routerType === 'pages',
    routerType,
    cacheIndicator: enableCacheIndicator ? 'ready' : 'disabled',
  }
}

export function mergeErrorEvent(
  events: readonly RuntimeErrorEvent[],
  pendingEvent: RuntimeErrorEvent,
  getOwnerStack: (error: Error) => string | null | undefined
): readonly RuntimeErrorEvent[] {
  const matchesError = (event: RuntimeErrorEvent) =>
    // SpiderMonkey and JavaScriptCore don't include the error message in the stack.
    // We don't want to dedupe errors with different messages for which we don't have a good stack.
    '' + event.error === '' + pendingEvent.error &&
    (event.error.stack === pendingEvent.error.stack ||
      // TODO: Let ReactDevTools control deduping instead?
      getStackIgnoringStrictMode(event.error.stack) ===
        getStackIgnoringStrictMode(pendingEvent.error.stack)) &&
    getOwnerStack(event.error) === getOwnerStack(pendingEvent.error)

  let duplicateIndex = events.findIndex(
    (event) =>
      matchesError(event) &&
      event.boundary?.kind === pendingEvent.boundary?.kind &&
      event.boundary?.name === pendingEvent.boundary?.name
  )

  if (duplicateIndex === -1 && pendingEvent.isFatal) {
    // A previous console report may become a fatal render error. Preserve its
    // ID while attaching the catcher, without merging different caught paths.
    duplicateIndex = events.findIndex(
      (event) =>
        matchesError(event) && !event.isFatal && event.boundary === undefined
    )
  }
  if (duplicateIndex === -1) {
    return [...events, pendingEvent]
  }

  const duplicate = events[duplicateIndex]
  if (pendingEvent.isFatal && !duplicate.isFatal) {
    return events.map((event, index) =>
      index === duplicateIndex ? { ...pendingEvent, id: duplicate.id } : event
    )
  }

  return events
}

export function useErrorOverlayReducer(
  routerType: 'pages' | 'app',
  getOwnerStack: (error: Error) => string | null | undefined,
  isRecoverableError: (error: Error) => boolean,
  enableCacheIndicator: boolean,
  enableRuntimeErrorReporting: boolean = false
) {
  function pushErrorFilterDuplicates(
    events: readonly SupportedErrorEvent[],
    id: number,
    error: Error,
    metadata: RuntimeErrorMetadata | undefined
  ): readonly SupportedErrorEvent[] {
    const ownerStack = getOwnerStack(error)
    const frames = parseStack((error.stack || '') + (ownerStack || ''))
    const pendingEvent: SupportedErrorEvent = {
      id,
      error,
      frames,
      type:
        enableRuntimeErrorReporting && metadata !== undefined
          ? 'runtime'
          : isRecoverableError(error)
            ? 'recoverable'
            : isConsoleError(error)
              ? 'console'
              : 'runtime',
    }
    if (enableRuntimeErrorReporting) {
      return mergeErrorEvent(
        events as readonly RuntimeErrorEvent[],
        {
          ...pendingEvent,
          isFatal: metadata?.fatal ?? false,
          boundary: metadata?.boundary,
        },
        getOwnerStack
      )
    }
    const pendingEvents = events.filter((event) => {
      return (
        '' + event.error !== '' + pendingEvent.error ||
        (event.error.stack !== pendingEvent.error.stack &&
          getStackIgnoringStrictMode(event.error.stack) !==
            getStackIgnoringStrictMode(pendingEvent.error.stack)) ||
        getOwnerStack(event.error) !== getOwnerStack(pendingEvent.error)
      )
    })
    if (pendingEvents.length === events.length) {
      pendingEvents.push(pendingEvent)
      return pendingEvents
    }
    return events
  }

  return useReducer(
    (state: OverlayState, action: DispatcherEvent): OverlayState => {
      switch (action.type) {
        case ACTION_DEBUG_INFO: {
          return { ...state, debugInfo: action.debugInfo }
        }
        case ACTION_CACHE_INDICATOR: {
          return { ...state, cacheIndicator: action.cacheIndicator }
        }
        case ACTION_STATIC_INDICATOR: {
          return { ...state, staticIndicator: action.staticIndicator }
        }
        case ACTION_BUILD_OK: {
          return { ...state, buildError: null }
        }
        case ACTION_BUILD_ERROR: {
          return { ...state, buildError: action.message }
        }
        case ACTION_BEFORE_REFRESH: {
          return { ...state, refreshState: { type: 'pending', errors: [] } }
        }
        case ACTION_REFRESH: {
          return {
            ...state,
            buildError: null,
            errors:
              // Errors can come in during updates. In this case, UNHANDLED_ERROR
              // and UNHANDLED_REJECTION events might be dispatched between the
              // BEFORE_REFRESH and the REFRESH event. We want to keep those errors
              // around until the next refresh. Otherwise we run into a race
              // condition where those errors would be cleared on refresh completion
              // before they can be displayed.
              state.refreshState.type === 'pending'
                ? state.refreshState.errors
                : [],
            refreshState: { type: 'idle' },
          }
        }
        case ACTION_UNHANDLED_ERROR:
        case ACTION_UNHANDLED_REJECTION: {
          switch (state.refreshState.type) {
            case 'idle': {
              return {
                ...state,
                nextId: state.nextId + 1,
                errors: pushErrorFilterDuplicates(
                  state.errors,
                  state.nextId,
                  action.reason,
                  action.metadata
                ),
              }
            }
            case 'pending': {
              return {
                ...state,
                nextId: state.nextId + 1,
                refreshState: {
                  ...state.refreshState,
                  errors: pushErrorFilterDuplicates(
                    state.errors,
                    state.nextId,
                    action.reason,
                    action.metadata
                  ),
                },
              }
            }
            default:
              return state
          }
        }
        case ACTION_VERSION_INFO: {
          return { ...state, versionInfo: action.versionInfo }
        }
        case ACTION_DEV_INDICATOR_SET: {
          return {
            ...state,
            disableDevIndicator: action.disabled,
            devIndicatorHideVersion:
              state.devIndicatorHideVersion + (action.disabled ? 1 : 0),
            isErrorOverlayOpen:
              action.disabled && !state.buildError
                ? false
                : state.isErrorOverlayOpen,
          }
        }
        case ACTION_DEV_INDICATOR: {
          return {
            ...state,
            showIndicator: true,
            disableDevIndicator:
              shouldDisableDevIndicator || !!action.devIndicator.disabledUntil,
          }
        }
        case ACTION_ERROR_OVERLAY_OPEN: {
          return {
            ...state,
            isErrorOverlayOpen: true,
            errorOverlayTab: action.tab,
          }
        }
        case ACTION_ERROR_OVERLAY_CLOSE: {
          return { ...state, isErrorOverlayOpen: false }
        }
        case ACTION_ERROR_OVERLAY_TOGGLE: {
          return { ...state, isErrorOverlayOpen: !state.isErrorOverlayOpen }
        }
        case ACTION_BUILDING_INDICATOR_SHOW: {
          return { ...state, buildingIndicator: true }
        }
        case ACTION_BUILDING_INDICATOR_HIDE: {
          return { ...state, buildingIndicator: false }
        }
        case ACTION_RENDERING_INDICATOR_SHOW: {
          return { ...state, renderingIndicator: true }
        }
        case ACTION_RENDERING_INDICATOR_HIDE: {
          return { ...state, renderingIndicator: false }
        }

        case ACTION_DEVTOOLS_POSITION: {
          return { ...state, devToolsPosition: action.devToolsPosition }
        }
        case ACTION_DEVTOOLS_PANEL_POSITION: {
          return {
            ...state,
            devToolsPanelPosition: {
              ...state.devToolsPanelPosition,
              [action.key]: action.devToolsPanelPosition,
            },
          }
        }

        case ACTION_DEVTOOLS_SCALE: {
          return { ...state, scale: action.scale }
        }
        case ACTION_DEVTOOL_UPDATE_ROUTE_STATE: {
          return { ...state, page: action.page, tree: action.tree }
        }
        case ACTION_DEVTOOLS_CONFIG: {
          const {
            theme,
            disableDevIndicator,
            devToolsPosition,
            devToolsPanelPosition,
            devToolsPanelSize,
            scale,
            requestInsights: requestInsightsConfig,
          } = action.devToolsConfig

          return {
            ...state,
            theme: theme ?? state.theme,
            disableDevIndicator:
              disableDevIndicator ?? state.disableDevIndicator,
            devToolsPosition: devToolsPosition ?? state.devToolsPosition,
            devToolsPanelPosition:
              devToolsPanelPosition ?? state.devToolsPanelPosition,
            scale: scale ?? state.scale,
            devToolsPanelSize: devToolsPanelSize ?? state.devToolsPanelSize,
            requestInsightsConfig: requestInsightsConfig
              ? {
                  showInternal:
                    requestInsightsConfig.showInternal ??
                    state.requestInsightsConfig.showInternal,
                  verbose:
                    requestInsightsConfig.verbose ??
                    state.requestInsightsConfig.verbose,
                }
              : state.requestInsightsConfig,
          }
        }
        case ACTION_INSTANT_NAVS_TOGGLE: {
          return { ...state, instantNavs: !state.instantNavs }
        }
        case ACTION_INSTANT_NAVS_RESET: {
          return { ...state, instantNavs: false }
        }
        case ACTION_INSTANT_ERRORS_CLEAR: {
          const remaining = state.errors.filter((event) => {
            const route = getInstantErrorRoute(event.error)
            if (route === null) return true
            return routeTemplateMatchesPath(route, action.currentPath)
          })
          if (remaining.length === state.errors.length) {
            return state
          }
          return { ...state, errors: remaining }
        }
        case ACTION_REQUEST_INSIGHTS_SNAPSHOT: {
          return { ...state, requestInsights: action.snapshot.requests }
        }
        case ACTION_VULNERABILITY_INSIGHT: {
          return {
            ...state,
            hasVulnerabilityInsight: action.hasVulnerabilityInsight,
          }
        }
        default: {
          return state
        }
      }
    },
    getInitialState(routerType, enableCacheIndicator)
  )
}
