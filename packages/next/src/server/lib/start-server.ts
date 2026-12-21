// Standalone servers and older custom servers require this path. Their
// startup APIs are already async, including on Node without require(esm).
export type {
  PrivateServer,
  PublicServer,
  StartServerOptions,
  StartServerResult,
} from './start-server.mjs'

type Server = typeof import('./start-server.mjs')

export const startServer: Server['startServer'] = async (options) => {
  const server = await import('./start-server.mjs')
  return server.startServer(options)
}

// Custom servers (including tests running inside Jest's CommonJS VM without
// --experimental-vm-modules) call getRequestHandlers without needing the CLI
// server lifecycle in start-server.mjs.
export const getRequestHandlers: Server['getRequestHandlers'] = async ({
  dir,
  port,
  isDev,
  onDevServerCleanup,
  onDevServerLockAcquired,
  server,
  hostname,
  minimalMode,
  keepAliveTimeout,
  experimentalHttpsServer,
  serverFastRefresh,
  quiet,
}) => {
  if (isDev) {
    ;(
      require('./enable-compile-cache') as typeof import('./enable-compile-cache')
    ).enableCompileCache()
  }
  void (require('./cpu-profile') as typeof import('./cpu-profile'))
  const { initialize } =
    require('./router-server') as typeof import('./router-server')
  return initialize({
    dir,
    port,
    hostname,
    onDevServerCleanup,
    onDevServerLockAcquired,
    dev: isDev,
    minimalMode,
    server,
    keepAliveTimeout,
    experimentalHttpsServer,
    serverFastRefresh,
    quiet,
  })
}
