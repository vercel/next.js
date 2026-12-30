import {
  ACTION_NAVIGATE,
  ACTION_SERVER_PATCH,
  ACTION_RESTORE,
  ACTION_REFRESH,
  ACTION_HMR_REFRESH,
  ACTION_SERVER_ACTION,
} from './router-reducer-types'
import type {
  ReducerActions,
  ReducerState,
  ReadonlyReducerState,
} from './router-reducer-types'
import { navigateReducer } from './reducers/navigate-reducer'
import { serverPatchReducer } from './reducers/server-patch-reducer'
import { restoreReducer } from './reducers/restore-reducer'
import { refreshReducer } from './reducers/refresh-reducer'

let cachedServerActionReducer:
  | typeof import('./reducers/server-action-reducer').serverActionReducer
  | null = null
let serverActionReducerPromise: Promise<
  typeof import('./reducers/server-action-reducer')
> | null = null

function importServerActionReducer(): Promise<
  typeof import('./reducers/server-action-reducer')
> {
  if (process.env.NODE_ENV === 'production' && typeof window !== 'undefined') {
    if (serverActionReducerPromise === null) {
      serverActionReducerPromise =
        import('./reducers/server-action-reducer').then(
          (mod) => {
            cachedServerActionReducer = mod.serverActionReducer
            return mod
          },
          (err) => {
            serverActionReducerPromise = null
            throw err
          }
        )
    }
    return serverActionReducerPromise
  }
  return Promise.reject(
    new Error('serverActionReducer cannot be called on the server')
  )
}

export function preloadServerActionReducer(): void {
  if (
    process.env.NODE_ENV === 'production' &&
    typeof window !== 'undefined' &&
    cachedServerActionReducer === null
  ) {
    importServerActionReducer().catch(() => {})
  }
}

async function loadServerActionReducer(): Promise<
  typeof import('./reducers/server-action-reducer')
> {
  if (process.env.__NEXT_USE_OFFLINE) {
    const { checkOfflineError, getOffline, waitForConnection } =
      require('../offline') as typeof import('../offline')
    const offline = getOffline()
    if (offline !== null) {
      await waitForConnection(offline)
    }
    try {
      return await importServerActionReducer()
    } catch (err) {
      if (checkOfflineError(err)) {
        const offlineAfterError = getOffline()
        if (offlineAfterError !== null) {
          await waitForConnection(offlineAfterError)
        }
        return await importServerActionReducer()
      }
      throw err
    }
  }
  return importServerActionReducer()
}

/**
 * Reducer that handles the app-router state updates.
 */
function clientReducer(
  state: ReadonlyReducerState,
  action: ReducerActions
): ReducerState {
  switch (action.type) {
    case ACTION_NAVIGATE: {
      return navigateReducer(state, action)
    }
    case ACTION_SERVER_PATCH: {
      return serverPatchReducer(state, action)
    }
    case ACTION_RESTORE: {
      return restoreReducer(state, action)
    }
    case ACTION_REFRESH: {
      return refreshReducer(state, action)
    }
    case ACTION_HMR_REFRESH: {
      if (process.env.NODE_ENV === 'development') {
        const { hmrRefreshReducer } =
          require('./reducers/hmr-refresh-reducer') as typeof import('./reducers/hmr-refresh-reducer')
        return hmrRefreshReducer(state, action)
      } else {
        throw new Error(
          'hmrRefresh can only be used in development mode. Please use refresh instead.'
        )
      }
    }
    case ACTION_SERVER_ACTION: {
      if (process.env.NODE_ENV !== 'production') {
        const { serverActionReducer } =
          require('./reducers/server-action-reducer') as typeof import('./reducers/server-action-reducer')
        return serverActionReducer(state, action)
      }
      if (cachedServerActionReducer !== null) {
        return cachedServerActionReducer(state, action)
      }
      return loadServerActionReducer().then(
        ({ serverActionReducer }) => serverActionReducer(state, action),
        (err) => {
          action.reject(err)
          return state
        }
      )
    }
    // This case should never be hit as dispatch is strongly typed.
    default:
      throw new Error('Unknown action')
  }
}

function serverReducer(
  state: ReadonlyReducerState,
  _action: ReducerActions
): ReducerState {
  return state
}

// we don't run the client reducer on the server, so we use a noop function for better tree shaking
export const reducer =
  typeof window === 'undefined' ? serverReducer : clientReducer
