// Preloaded into every Node.js process of the build (via NODE_OPTIONS) to
// emulate an environment where connections to the loopback interface are
// silently dropped, e.g. a sandbox or firewall that never answers.
//
// Outgoing connections to the loopback interface never complete and never
// fail: the socket stays in the connecting state, so writes are buffered
// forever, and a timer keeps the process alive.
const net = require('node:net')

const originalConnect = net.Socket.prototype.connect

net.Socket.prototype.connect = function connect(...args) {
  let host
  if (typeof args[0] === 'object' && args[0] !== null) {
    host = args[0].host
  } else if (typeof args[1] === 'string') {
    host = args[1]
  }

  const isLocal =
    host === undefined ||
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1'

  if (!isLocal) {
    return originalConnect.apply(this, args)
  }

  this.connecting = true
  setInterval(() => {}, 1 << 30)

  return this
}
