/* global __non_webpack_require__ -- provided by the runtime bundler */
// The React Flight client bindings for the active bundler, loaded from a
// sidecar file (see ./load-sidecar.js).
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
        './flight-turbopack-client-experimental.runtime.prod.js'
      )
    } else {
      factory = __non_webpack_require__(
        './flight-turbopack-client-experimental.runtime.dev.js'
      )
    }
  } else {
    if (process.env.NODE_ENV === 'production') {
      factory = __non_webpack_require__(
        './flight-turbopack-client.runtime.prod.js'
      )
    } else {
      factory = __non_webpack_require__(
        './flight-turbopack-client.runtime.dev.js'
      )
    }
  }
} else {
  if (process.env.__NEXT_EXPERIMENTAL_REACT) {
    if (process.env.NODE_ENV === 'production') {
      factory = __non_webpack_require__(
        './flight-webpack-client-experimental.runtime.prod.js'
      )
    } else {
      factory = __non_webpack_require__(
        './flight-webpack-client-experimental.runtime.dev.js'
      )
    }
  } else {
    if (process.env.NODE_ENV === 'production') {
      factory = __non_webpack_require__(
        './flight-webpack-client.runtime.prod.js'
      )
    } else {
      factory = __non_webpack_require__(
        './flight-webpack-client.runtime.dev.js'
      )
    }
  }
}

module.exports = factory(sidecarRequire)
