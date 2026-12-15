/* global __non_webpack_require__ -- provided by the runtime bundler */
// The React Flight server and static bindings for the active bundler, loaded
// from a sidecar file (see ./load-sidecar.js). `server.node.js` and
// `static.node.js` both re-export from this module, so they share a single
// instance per runtime bundle instance and layer, like the `server.node` and
// `static.node` entries of the React package share their implementation.
//
// The sidecar paths must stay static strings so that file tracing can find
// them.
const createSidecarRequire = require('./load-sidecar')

// Resolved through the runtime bundle's aliases for the importing layer.
const sidecarRequire = createSidecarRequire({
  react: require('react'),
  'react-dom': require('react-dom'),
})

let factory
if (process.env.TURBOPACK) {
  if (process.env.__NEXT_EXPERIMENTAL_REACT) {
    if (process.env.NODE_ENV === 'production') {
      factory = __non_webpack_require__(
        './flight-turbopack-server-experimental.runtime.prod.js'
      )
    } else {
      factory = __non_webpack_require__(
        './flight-turbopack-server-experimental.runtime.dev.js'
      )
    }
  } else {
    if (process.env.NODE_ENV === 'production') {
      factory = __non_webpack_require__(
        './flight-turbopack-server.runtime.prod.js'
      )
    } else {
      factory = __non_webpack_require__(
        './flight-turbopack-server.runtime.dev.js'
      )
    }
  }
} else {
  if (process.env.__NEXT_EXPERIMENTAL_REACT) {
    if (process.env.NODE_ENV === 'production') {
      factory = __non_webpack_require__(
        './flight-webpack-server-experimental.runtime.prod.js'
      )
    } else {
      factory = __non_webpack_require__(
        './flight-webpack-server-experimental.runtime.dev.js'
      )
    }
  } else {
    if (process.env.NODE_ENV === 'production') {
      factory = __non_webpack_require__(
        './flight-webpack-server.runtime.prod.js'
      )
    } else {
      factory = __non_webpack_require__(
        './flight-webpack-server.runtime.dev.js'
      )
    }
  }
}

module.exports = factory(sidecarRequire)
