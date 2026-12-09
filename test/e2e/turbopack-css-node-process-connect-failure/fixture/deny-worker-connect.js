// Preloaded via NODE_OPTIONS. Only intercept the connection to the endpoint
// Turbopack passes as the worker's first argument, not other connections in
// the build or dev server.
const net = require('node:net')

const originalConnect = net.Socket.prototype.connect

net.Socket.prototype.connect = function connect(...args) {
  // net.createConnection forwards its already-normalized arguments as an array.
  const options = Array.isArray(args[0]) ? args[0][0] : args[0]
  const endpoint = process.argv[2]
  if (endpoint === undefined || options?.path !== endpoint) {
    return originalConnect.apply(this, args)
  }

  process.nextTick(() => {
    this.destroy(new Error('connect EACCES: worker IPC denied by test'))
  })
  return this
}
