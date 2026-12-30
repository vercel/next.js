/* global __non_webpack_require__ -- provided by the runtime bundler */
// The precompiled `app` runtime bundles serve both Turbopack and webpack
// builds, so they don't bundle the React Flight bindings
// (`react-server-dom-{turbopack,webpack}`). Instead, the bindings for each
// bundler are built into sidecar files next to the runtime bundle (see
// `makeFlightSidecarConfig` in `next-runtime.webpack-config.js`). Each sidecar
// exports a factory that takes a `require` function, so the bindings use the
// React instances of the bundle (and layer) that loads them rather than
// resolving `react` through Node.js.
//
// This module creates that `require` function. It only provides the modules
// the Flight bindings actually import. Keep the list in sync with
// `flightSidecarExternals` in `next-runtime.webpack-config.js`, which fails the
// build if a sidecar needs anything else. The Node.js built-ins are listed
// statically so that file tracing doesn't have to follow a dynamic `require`.
module.exports = function createSidecarRequire(deps) {
  return function sidecarRequire(id) {
    switch (id) {
      case 'react':
        return deps.react
      case 'react-dom':
        return deps['react-dom']
      case 'async_hooks':
        return __non_webpack_require__('async_hooks')
      case 'crypto':
        return __non_webpack_require__('crypto')
      case 'stream':
        return __non_webpack_require__('stream')
      case 'util':
        return __non_webpack_require__('util')
      default:
        throw new Error(
          `Unexpected require of "${id}" from the React Flight bindings. This is a bug in Next.js.`
        )
    }
  }
}
