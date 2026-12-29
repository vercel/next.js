type ServerActionReducer =
  typeof import('./reducers/server-action-reducer').serverActionReducer

let cachedServerActionReducer: ServerActionReducer | null = null
let serverActionReducerPromise: Promise<ServerActionReducer> | null = null

export function getCachedServerActionReducer(): ServerActionReducer | null {
  return cachedServerActionReducer
}

export function loadServerActionReducer(): Promise<ServerActionReducer> {
  if (typeof window !== 'undefined') {
    if (serverActionReducerPromise === null) {
      serverActionReducerPromise =
        import('./reducers/server-action-reducer').then(
          ({ serverActionReducer }) => {
            cachedServerActionReducer = serverActionReducer
            return serverActionReducer
          },
          (err) => {
            // Allow subsequent invocations to retry if chunk loading failed.
            serverActionReducerPromise = null
            throw err
          }
        )
    }
    return serverActionReducerPromise
  } else {
    return Promise.reject(
      new Error(
        'Server Actions cannot be invoked on the server via the client router.'
      )
    )
  }
}

export function preloadServerActionReducer(): void {
  if (typeof window !== 'undefined' && cachedServerActionReducer === null) {
    void loadServerActionReducer().catch(() => {})
  }
}
