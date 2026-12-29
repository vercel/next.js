// Loads the Server Action reducer on demand, so that it isn't part of the
// initial bundle of every page.

import type {
  ReadonlyReducerState,
  ReducerState,
  ServerActionAction,
} from '../router-reducer-types'

let cachedServerActionReducer:
  | typeof import('./server-action-reducer').serverActionReducer
  | null = null
let serverActionReducerPromise: Promise<
  typeof import('./server-action-reducer')
> | null = null

function importServerActionReducer(): Promise<
  typeof import('./server-action-reducer')
> {
  if (process.env.NODE_ENV === 'production' && typeof window !== 'undefined') {
    if (serverActionReducerPromise === null) {
      serverActionReducerPromise = import('./server-action-reducer').then(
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
  typeof import('./server-action-reducer')
> {
  if (process.env.__NEXT_USE_OFFLINE) {
    const { checkOfflineError, getOffline, waitForConnection } =
      require('../../offline') as typeof import('../../offline')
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

export function lazyServerActionReducer(
  state: ReadonlyReducerState,
  action: ServerActionAction
): ReducerState {
  if (process.env.NODE_ENV !== 'production') {
    const { serverActionReducer } =
      require('./server-action-reducer') as typeof import('./server-action-reducer')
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
