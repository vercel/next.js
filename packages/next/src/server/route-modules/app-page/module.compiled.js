if (process.env.NEXT_RUNTIME === 'edge') {
  module.exports = require('next/dist/server/route-modules/app-page/module.js')
} else {
  // There is one runtime bundle per React channel and mode, shared by Turbopack and webpack.
  // It exports a factory that takes the bundler and the loaders of the React
  // Flight bindings for that bundler, which are separate sidecar files.
  //
  // `process.env.TURBOPACK`, `process.env.__NEXT_EXPERIMENTAL_REACT` and
  // `process.env.NODE_ENV` are inlined here by the user's bundler, so the
  // `require`s of the other branches are removed before file tracing, and only
  // the sidecars of the active bundler, channel and mode are traced. The
  // runtime bundle doesn't read `process.env.TURBOPACK` from the environment:
  // webpack servers don't set it, and Turbopack's runtime only sets it once a
  // Turbopack chunk has loaded.
  //
  // Keep every `require` a static string inside a compile-time branch.
  let runtime
  let flight
  if (process.env.__NEXT_EXPERIMENTAL_REACT) {
    if (process.env.NODE_ENV === 'development') {
      runtime = require('next/dist/compiled/next-server/app-page-experimental.runtime.dev.js')
      if (process.env.TURBOPACK) {
        flight = {
          server: () =>
            require('next/dist/compiled/next-server/flight-turbopack-server-experimental.runtime.dev.js'),
          client: () =>
            require('next/dist/compiled/next-server/flight-turbopack-client-experimental.runtime.dev.js'),
        }
      } else {
        flight = {
          server: () =>
            require('next/dist/compiled/next-server/flight-webpack-server-experimental.runtime.dev.js'),
          client: () =>
            require('next/dist/compiled/next-server/flight-webpack-client-experimental.runtime.dev.js'),
        }
      }
    } else {
      runtime = require('next/dist/compiled/next-server/app-page-experimental.runtime.prod.js')
      if (process.env.TURBOPACK) {
        flight = {
          server: () =>
            require('next/dist/compiled/next-server/flight-turbopack-server-experimental.runtime.prod.js'),
          client: () =>
            require('next/dist/compiled/next-server/flight-turbopack-client-experimental.runtime.prod.js'),
        }
      } else {
        flight = {
          server: () =>
            require('next/dist/compiled/next-server/flight-webpack-server-experimental.runtime.prod.js'),
          client: () =>
            require('next/dist/compiled/next-server/flight-webpack-client-experimental.runtime.prod.js'),
        }
      }
    }
  } else {
    if (process.env.NODE_ENV === 'development') {
      runtime = require('next/dist/compiled/next-server/app-page.runtime.dev.js')
      if (process.env.TURBOPACK) {
        flight = {
          server: () =>
            require('next/dist/compiled/next-server/flight-turbopack-server.runtime.dev.js'),
          client: () =>
            require('next/dist/compiled/next-server/flight-turbopack-client.runtime.dev.js'),
        }
      } else {
        flight = {
          server: () =>
            require('next/dist/compiled/next-server/flight-webpack-server.runtime.dev.js'),
          client: () =>
            require('next/dist/compiled/next-server/flight-webpack-client.runtime.dev.js'),
        }
      }
    } else {
      runtime = require('next/dist/compiled/next-server/app-page.runtime.prod.js')
      if (process.env.TURBOPACK) {
        flight = {
          server: () =>
            require('next/dist/compiled/next-server/flight-turbopack-server.runtime.prod.js'),
          client: () =>
            require('next/dist/compiled/next-server/flight-turbopack-client.runtime.prod.js'),
        }
      } else {
        flight = {
          server: () =>
            require('next/dist/compiled/next-server/flight-webpack-server.runtime.prod.js'),
          client: () =>
            require('next/dist/compiled/next-server/flight-webpack-client.runtime.prod.js'),
        }
      }
    }
  }
  module.exports = runtime(process.env.TURBOPACK, flight)
}
