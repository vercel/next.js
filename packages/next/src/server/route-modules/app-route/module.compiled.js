if (process.env.NEXT_RUNTIME === 'edge') {
  module.exports = require('next/dist/server/route-modules/app-route/module.js')
} else {
  // There is one runtime bundle per React channel and mode, shared by Turbopack and webpack.
  // It exports a factory that takes the bundler. `process.env.TURBOPACK` is
  // inlined here by the user's bundler. The runtime bundle doesn't read it from
  // the environment: webpack servers don't set it, and Turbopack's runtime only
  // sets it once a Turbopack chunk has loaded.
  if (process.env.__NEXT_EXPERIMENTAL_REACT) {
    if (process.env.NODE_ENV === 'development') {
      module.exports =
        require('next/dist/compiled/next-server/app-route-experimental.runtime.dev.js')(
          process.env.TURBOPACK
        )
    } else {
      module.exports =
        require('next/dist/compiled/next-server/app-route-experimental.runtime.prod.js')(
          process.env.TURBOPACK
        )
    }
  } else {
    if (process.env.NODE_ENV === 'development') {
      module.exports =
        require('next/dist/compiled/next-server/app-route.runtime.dev.js')(
          process.env.TURBOPACK
        )
    } else {
      module.exports =
        require('next/dist/compiled/next-server/app-route.runtime.prod.js')(
          process.env.TURBOPACK
        )
    }
  }
}
