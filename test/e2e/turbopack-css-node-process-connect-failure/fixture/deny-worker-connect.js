// Preloaded via NODE_OPTIONS. Only intercept the connection to the endpoint
// Turbopack passes as the worker's first argument, not other connections in
// the build or dev server.
const net = require('node:net')

const originalConnect = net.Socket.prototype.connect

net.Socket.prototype.connect = function connect(...args) {
  // net.createConnection forwards its already-normalized arguments as an array.
  const options = Array.isArray(args[0]) ? args[0][0] : args[0]
  const endpoint = process.argv[2]
  let message
  if (
    process.env.TEST_DENY_WORKER_CONNECT === 'tcp' &&
    options?.host === '127.0.0.1' &&
    String(options.port) === endpoint
  ) {
    message = 'connect ENETUNREACH 127.0.0.1'
  } else if (
    process.env.TEST_DENY_WORKER_CONNECT === 'ipc' &&
    endpoint !== undefined &&
    options?.path === endpoint
  ) {
    message = 'connect EACCES: worker IPC denied by test'
  }

  if (!message) {
    return originalConnect.apply(this, args)
  }

  process.nextTick(() => this.destroy(new Error(message)))
  return this
}
