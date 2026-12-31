import type { Dispatch } from 'react'
import {
  startTransition,
  use,
  useEffect,
  useMemo,
  useOptimistic,
  useState,
} from 'react'
import { isThenable } from '../../shared/lib/is-thenable'
import type { AppRouterActionQueue } from './app-router-instance'
import {
  RouterActionType,
  type AppRouterState,
  type HmrRefreshAction,
  type ReducerActions,
  type ReducerState,
} from './router-reducer/router-reducer-types'

export function throwUninitializedRouterError(): never {
  throw new Error(
    'Internal Next.js error: Router action dispatched before initialization.'
  )
}

// The app router state lives outside of React, so we can import the dispatch
// method directly wherever we need it, rather than passing it around via props
// or context.
let dispatch: Dispatch<ReducerActions> | null = null

/**
 * Called when the instant navigation test lock is released. If the router
 * is initialized, dispatches a soft refresh to fetch dynamic data. If not
 * (e.g. the lock was released before hydration finished), falls back to a
 * hard reload.
 */
export function refreshOnInstantNavigationUnlock() {
  if (process.env.__NEXT_EXPOSE_TESTING_API) {
    if (dispatch !== null) {
      dispatch({
        type: RouterActionType.Refresh,
        bypassCacheInvalidation: true,
      })
    } else {
      window.location.reload()
    }
  }
}

// Development only. The HMR WebSocket is opened before the App Router hydrates
// (see `client/app-index.tsx`), so a server change can be reported before
// `dispatch` is initialized. Keep the newest such refresh and dispatch it once
// the router has mounted, instead of losing it and showing stale content. One
// refresh fetches the latest server state, and `hmrRefresh` aborts superseded
// generations, so only the newest one is needed.
let pendingHmrRefresh: HmrRefreshAction | null = null

export function dispatchAppRouterAction(action: ReducerActions) {
  if (
    process.env.NODE_ENV !== 'production' &&
    action.type === RouterActionType.HmrRefresh
  ) {
    if (dispatch === null) {
      pendingHmrRefresh = action
      return
    }
    // `dispatch` is assigned during render, before the mount effect below
    // flushes an early refresh. A newer refresh supersedes that one.
    pendingHmrRefresh = null
  }

  if (dispatch === null) {
    throwUninitializedRouterError()
  }
  dispatch(action)
}

// Optimistic state setter for experimental_gesturePush. Only should be used
// during a gesture transition.
let setGestureRouterState: ((state: ReducerState) => void) | null = null

export function dispatchGestureState(state: ReducerState) {
  if (process.env.__NEXT_GESTURE_TRANSITION) {
    if (setGestureRouterState === null) {
      throwUninitializedRouterError()
    }
    setGestureRouterState(state)
  }
}

const promisesWithDebugInfo: WeakMap<
  Promise<AppRouterState>,
  Promise<AppRouterState> & { _debugInfo?: Array<unknown> }
  // TODO(as-any): pre-existing cast, not yet reviewed
  // eslint-disable-next-line @next/internal/no-as-any
> = process.env.NODE_ENV !== 'production' ? new WeakMap() : (null as any)

export function useActionQueue(
  actionQueue: AppRouterActionQueue
): AppRouterState {
  const [canonicalState, setState] = useState<ReducerState>(actionQueue.state)

  // Wrap the canonical state in useOptimistic to support
  // experimental_gesturePush. During a gesture transition, this returns a fork
  // of the router state that represents the eventual target if/when the gesture
  // completes. Otherwise it returns the canonical state.
  let state: ReducerState = canonicalState
  if (process.env.__NEXT_GESTURE_TRANSITION) {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const [optimisticState, setGesture] = useOptimistic(canonicalState)
    state = optimisticState
    if (typeof window !== 'undefined') {
      setGestureRouterState = setGesture
    }
  }

  // Because of a known issue that requires to decode Flight streams inside the
  // render phase, we have to be a bit clever and assign the dispatch method to
  // a module-level variable upon initialization. The useState hook in this
  // module only exists to synchronize state that lives outside of React.
  // Ideally, what we'd do instead is pass the state as a prop to root.render;
  // this is conceptually how we're modeling the app router state, despite the
  // weird implementation details.
  let nextDispatch: Dispatch<ReducerActions>

  if (process.env.NODE_ENV !== 'production') {
    const { useAppDevRenderingIndicator } =
      require('../../next-devtools/userspace/use-app-dev-rendering-indicator') as typeof import('../../next-devtools/userspace/use-app-dev-rendering-indicator')
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const appDevRenderingIndicator = useAppDevRenderingIndicator()

    // Dispatch an HMR refresh that arrived before `dispatch` was initialized.
    // eslint-disable-next-line react-hooks/rules-of-hooks
    useEffect(() => {
      const action = pendingHmrRefresh
      pendingHmrRefresh = null
      if (action !== null) {
        startTransition(() => dispatchAppRouterAction(action))
      }
    }, [])

    nextDispatch = (action: ReducerActions) => {
      appDevRenderingIndicator(() => {
        actionQueue.dispatch(action, setState)
      })
    }
  } else {
    nextDispatch = (action: ReducerActions) =>
      actionQueue.dispatch(action, setState)
  }

  if (typeof window !== 'undefined') {
    dispatch = nextDispatch
  }

  // When navigating to a non-prefetched route, then App Router state will be
  // blocked until the server responds. We need to transfer the `_debugInfo`
  // from the underlying Flight response onto the top-level promise that is
  // passed to React (via `use`) so that the latency is accurately represented
  // in the React DevTools.
  const stateWithDebugInfo =
    process.env.NODE_ENV !== 'production'
      ? // eslint-disable-next-line react-hooks/rules-of-hooks
        useMemo(() => {
          if (isThenable(state)) {
            // useMemo can't be used to cache a Promise since the memoized value is thrown
            // away when we suspend. So we use a WeakMap to cache the Promise with debug info.
            let promiseWithDebugInfo = promisesWithDebugInfo.get(state)
            if (promiseWithDebugInfo === undefined) {
              const debugInfo: Array<unknown> = []
              promiseWithDebugInfo = Promise.resolve(state).then(
                (asyncState) => {
                  if (asyncState.debugInfo !== null) {
                    debugInfo.push(...asyncState.debugInfo)
                  }
                  return asyncState
                }
              ) as Promise<AppRouterState> & { _debugInfo?: Array<unknown> }
              promiseWithDebugInfo._debugInfo = debugInfo

              promisesWithDebugInfo.set(state, promiseWithDebugInfo)
            }

            return promiseWithDebugInfo
          }
          return state
        }, [state])
      : state

  return isThenable(stateWithDebugInfo)
    ? use(stateWithDebugInfo)
    : stateWithDebugInfo
}
