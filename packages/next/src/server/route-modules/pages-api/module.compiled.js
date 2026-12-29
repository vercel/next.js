if (process.env.NEXT_RUNTIME === 'edge') {
  module.exports = require('next/dist/server/route-modules/pages-api/module.js')
} else {
  // There is one runtime bundle per mode, shared by Turbopack and webpack.
  // It exports a factory that takes the bundler. `process.env.TURBOPACK` is
  // inlined here by the user's bundler. The runtime bundle doesn't read it from
  // the environment: webpack servers don't set it, and Turbopack's runtime only
  // sets it once a Turbopack chunk has loaded.
  if (process.env.NODE_ENV === 'development') {
    module.exports =
      require('next/dist/compiled/next-server/pages-api.runtime.dev.js')(
        process.env.TURBOPACK
      )
  } else {
    module.exports =
      require('next/dist/compiled/next-server/pages-api.runtime.prod.js')(
        process.env.TURBOPACK
      )
  }
}
