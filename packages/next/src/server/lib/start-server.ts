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

export const getRequestHandlers: Server['getRequestHandlers'] = async (
  options
) => {
  const server = await import('./start-server.mjs')
  return server.getRequestHandlers(options)
}
