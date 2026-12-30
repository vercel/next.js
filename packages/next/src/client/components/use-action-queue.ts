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

let dispatch: Dispatch<ReducerActions> | null = null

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
    pendingHmrRefresh = null
  }

  if (dispatch === null) {
    throwUninitializedRouterError()
  }
  dispatch(action)
}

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

  let state: ReducerState = canonicalState
  if (process.env.__NEXT_GESTURE_TRANSITION) {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const [optimisticState, setGesture] = useOptimistic(canonicalState)
    state = optimisticState
    if (typeof window !== 'undefined') {
      setGestureRouterState = setGesture
    }
  }

  let nextDispatch: Dispatch<ReducerActions>

  if (process.env.NODE_ENV !== 'production') {
    const { useAppDevRenderingIndicator } =
      require('../../next-devtools/userspace/use-app-dev-rendering-indicator') as typeof import('../../next-devtools/userspace/use-app-dev-rendering-indicator')
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const appDevRenderingIndicator = useAppDevRenderingIndicator()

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

  const stateWithDebugInfo =
    process.env.NODE_ENV !== 'production'
      ? // eslint-disable-next-line react-hooks/rules-of-hooks
        useMemo(() => {
          if (isThenable(state)) {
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
