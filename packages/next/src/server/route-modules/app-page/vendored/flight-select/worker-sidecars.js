/* global __non_webpack_require__ -- provided by the runtime bundler */
// The React Flight sidecar loaders for the dev worker bundles
// (`use-cache-probe-worker`, `dev-validation-worker`), which replace
// ./sidecars.js with this module (see `next-runtime.webpack-config.js`).
//
// The workers are entry scripts spawned by `next dev`, which sets
// `process.env.TURBOPACK`, and they inherit the parent env, so they select the
// bundler at runtime. They only run in development; production traces don't
// need them (Turbopack builds with `--debug-prerender` currently trace the
// whole `next-server` directory, which includes them, independently of this
// file). The paths must stay static strings relative to the worker bundle.
if (process.env.TURBOPACK) {
  if (process.env.__NEXT_EXPERIMENTAL_REACT) {
    module.exports = {
      server: () =>
        __non_webpack_require__(
          './flight-turbopack-server-experimental.runtime.dev.js'
        ),
      client: () =>
        __non_webpack_require__(
          './flight-turbopack-client-experimental.runtime.dev.js'
        ),
    }
  } else {
    module.exports = {
      server: () =>
        __non_webpack_require__('./flight-turbopack-server.runtime.dev.js'),
      client: () =>
        __non_webpack_require__('./flight-turbopack-client.runtime.dev.js'),
    }
  }
} else {
  if (process.env.__NEXT_EXPERIMENTAL_REACT) {
    module.exports = {
      server: () =>
        __non_webpack_require__(
          './flight-webpack-server-experimental.runtime.dev.js'
        ),
      client: () =>
        __non_webpack_require__(
          './flight-webpack-client-experimental.runtime.dev.js'
        ),
    }
  } else {
    module.exports = {
      server: () =>
        __non_webpack_require__('./flight-webpack-server.runtime.dev.js'),
      client: () =>
        __non_webpack_require__('./flight-webpack-client.runtime.dev.js'),
    }
  }
}
