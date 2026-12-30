import type {
  ReadonlyReducerState,
  ReducerActions,
  ReducerState,
} from './router-reducer/router-reducer-types'

export type ClientNavigationRuntime =
  typeof import('./client-navigation-runtime')

let cachedRuntime: ClientNavigationRuntime | null =
  (process.env.NODE_ENV !== 'production' ||
    process.env.__NEXT_EXPOSE_TESTING_API ||
    process.env.__NEXT_USE_OFFLINE ||
    process.env.__NEXT_CONCURRENT_ROUTER_QUEUE ||
    process.env.__NEXT_GESTURE_TRANSITION ||
    process.env.__NEXT_PREPARE_NAVIGATION ||
    process.env.__NEXT_INSTRUMENTATION_CLIENT_ROUTER_TRANSITION_EVENTS) &&
  typeof window !== 'undefined'
    ? (require('./client-navigation-runtime') as typeof import('./client-navigation-runtime'))
    : null
let runtimePromise: Promise<ClientNavigationRuntime> | null = null

export function getLoadedNavigationRuntime(): ClientNavigationRuntime | null {
  if (
    process.env.NODE_ENV !== 'production' ||
    process.env.__NEXT_EXPOSE_TESTING_API ||
    process.env.__NEXT_USE_OFFLINE ||
    process.env.__NEXT_CONCURRENT_ROUTER_QUEUE ||
    process.env.__NEXT_GESTURE_TRANSITION ||
    process.env.__NEXT_PREPARE_NAVIGATION ||
    process.env.__NEXT_INSTRUMENTATION_CLIENT_ROUTER_TRANSITION_EVENTS
  ) {
    return (
      cachedRuntime ??
      (cachedRuntime =
        require('./client-navigation-runtime') as typeof import('./client-navigation-runtime'))
    )
  }
  return cachedRuntime
}

export function loadNavigationRuntime(): Promise<ClientNavigationRuntime> {
  const sync = getLoadedNavigationRuntime()
  if (sync !== null) return Promise.resolve(sync)

  if (typeof window !== 'undefined') {
    if (runtimePromise === null) {
      runtimePromise = import('./client-navigation-runtime').then(
        async (mod) => {
          if (mod.initialHydrationReady !== null) {
            await mod.initialHydrationReady
          }
          cachedRuntime = mod
          return mod
        },
        (err) => {
          runtimePromise = null
          throw err
        }
      )
    }
    return runtimePromise
  }

  return Promise.reject(new Error('Navigation runtime unavailable on server'))
}

export function preloadNavigationRuntime(): void {
  if (
    process.env.NODE_ENV === 'production' &&
    !process.env.__NEXT_EXPOSE_TESTING_API &&
    !process.env.__NEXT_USE_OFFLINE &&
    !process.env.__NEXT_CONCURRENT_ROUTER_QUEUE &&
    !process.env.__NEXT_GESTURE_TRANSITION &&
    !process.env.__NEXT_PREPARE_NAVIGATION &&
    !process.env.__NEXT_INSTRUMENTATION_CLIENT_ROUTER_TRANSITION_EVENTS &&
    typeof window !== 'undefined' &&
    cachedRuntime === null
  ) {
    loadNavigationRuntime().catch(() => {})
  }
}

export function lazyReducer(
  state: ReadonlyReducerState,
  action: ReducerActions
): ReducerState {
  if (typeof window === 'undefined') {
    return state
  }
  const sync = getLoadedNavigationRuntime()
  if (sync !== null) {
    return sync.reducer(state, action)
  }
  return loadNavigationRuntime().then((mod) => mod.reducer(state, action))
}
