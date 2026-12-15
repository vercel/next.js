/* global __NEXT_FLIGHT_SIDECARS__ -- parameter of the runtime bundle factory */
// The loaders of the React Flight sidecars for the active bundler, React
// channel and mode: `{ server(): factory, client(): factory }`.
//
// `route-modules/app-page/module.compiled.js` passes them to the factory that
// wraps the `app-page` runtime bundle (see `wrapEntryChunks` in
// `next-runtime.webpack-config.js`). That module is compiled by the user's
// bundler, which inlines the bundler, channel and mode, so the sidecar
// `require`s of the other bundler are removed before file tracing runs, and
// only the active bundler's sidecars are traced and deployed. The runtime
// bundle itself must not reference sidecar files.
//
// The dev worker bundles aren't loaded through `module.compiled.js`; they use
// ./worker-sidecars.js instead.
if (
  typeof __NEXT_FLIGHT_SIDECARS__ !== 'object' ||
  __NEXT_FLIGHT_SIDECARS__ === null
) {
  throw new Error(
    'The React Flight bindings were not provided to the App Router runtime. Load it through `next/dist/server/route-modules/app-page/module.compiled`. This is a bug in Next.js.'
  )
}

module.exports = __NEXT_FLIGHT_SIDECARS__
