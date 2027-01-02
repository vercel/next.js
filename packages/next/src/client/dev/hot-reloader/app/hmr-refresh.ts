// The HMR refresh operation. Development only: nothing outside of the dev
// client may import this module at the top level, so that neither the operation
// nor its reducer ends up in a production bundle.
//
// This module must remain free of side effects at module scope: it's also
// compiled into the pre-compiled app-page development runtime (via
// use-action-queue.ts), where it never runs.

import { startTransition } from 'react'
import {
  dispatchAppRouterAction,
  isAppRouterInitialized,
} from '../../../components/use-action-queue'
import type {
  ReadonlyReducerState,
  ReducerState,
  RouterAction,
} from '../../../components/router-reducer/router-reducer-types'
import { refreshDynamicData } from '../../../components/router-reducer/reducers/refresh-reducer'
import { FreshnessPolicy } from '../../../components/render-tree'
import { resetKnownRoutes } from '../../../components/segment-cache/optimistic-routes'

interface HmrRefreshAction extends RouterAction {
  signal: AbortSignal | undefined
}

// Tracks the newest HMR refresh generation so that a newer refresh can abort
// the request of the one it supersedes.
let activeController: AbortController | null = null

// The HMR WebSocket is opened before the App Router hydrates (see
// `client/app-index.tsx`), so a server change can be reported before the router
// can process actions. Keep the newest such refresh and dispatch it once the
// router has mounted, instead of losing it and showing stale content. One
// refresh fetches the latest server state, and `hmrRefresh` aborts superseded
// generations, so only the newest one is needed.
let pendingAction: HmrRefreshAction | null = null

function hmrRefreshReducer(
  state: ReadonlyReducerState,
  action: HmrRefreshAction
): ReducerState {
  // HMR actions may wait behind a Server Action in the router queue. If a newer
  // generation superseded this one before it started, don't install a refresh
  // tree whose request is already canceled.
  if (action.signal?.aborted) {
    return state
  }

  return refreshDynamicData(state, FreshnessPolicy.HMRRefresh, action.signal)
}

export function hmrRefresh(): void {
  if (process.env.__NEXT_CONCURRENT_ROUTER_QUEUE) {
    // Keep in sync with the identical message in concurrent-router-queue.ts, so
    // all unimplemented behavior shares a single error (and error code).
    throw new Error(
      'Not implemented: this behavior is not yet supported when ' +
        '`experimental.concurrentRouterQueue` is enabled.'
    )
  }

  // Reset the known routes table so that route predictions are cleared
  // when routes change during development.
  resetKnownRoutes()
  let signal: AbortSignal | undefined
  if (process.env.__NEXT_SERVER_COMPONENTS_HMR_CANCELLATION) {
    // Abort the superseded generation before scheduling the new one, so its
    // request is torn down as early as possible. Halting (not rejecting)
    // makes the abort safe regardless of order.
    activeController?.abort()
    activeController = new AbortController()
    signal = activeController.signal
  }

  const action: HmrRefreshAction = { reducer: hmrRefreshReducer, signal }
  if (!isAppRouterInitialized()) {
    pendingAction = action
    return
  }
  // The router can process actions as soon as it renders, before the mount
  // effect flushes an early refresh. This newer refresh supersedes that one.
  pendingAction = null
  startTransition(() => dispatchAppRouterAction(action))
}

/**
 * Dispatches an HMR refresh that arrived before the router was initialized.
 * Called once the router has mounted.
 */
export function flushPendingHmrRefresh(): void {
  const action = pendingAction
  pendingAction = null
  if (action !== null) {
    startTransition(() => dispatchAppRouterAction(action))
  }
}
