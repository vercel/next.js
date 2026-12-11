const webpack = require('@rspack/core')
const path = require('path')
const { BundleAnalyzerPlugin } = require('webpack-bundle-analyzer')
const DevToolsIgnoreListPlugin = require('./webpack-plugins/devtools-ignore-list-plugin')

function shouldIgnorePath(modulePath) {
  // For consumers, everything will be considered 3rd party dependency if they use
  // the bundles we produce here.
  // In other words, this is all library code and should therefore be ignored.
  return true
}

const pagesExternals = [
  'react',
  'react/package.json',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
  'react/compiler-runtime',
  'react-dom',
  'react-dom/package.json',
  'react-dom/client',
  'react-dom/server',
  'react-dom/server.browser',
  'react-dom/server.edge',
  'react-server-dom-webpack/client',
  'react-server-dom-webpack/server',
  'react-server-dom-webpack/server.node',
  'react-server-dom-webpack/static',
]

const appExternals = []

// The Flight shims that load the Turbopack or webpack bindings from a sidecar
// file (see `flight-select/load-sidecar.js` and `flight-select/sidecars.js`).
const flightShim = (entry) =>
  `next/dist/server/route-modules/app-page/vendored/flight-select/${entry}.node.js`

function makeAppAliases({ experimental }) {
  const reactChannel = experimental ? '-experimental' : ''

  return {
    react$: `next/dist/compiled/react${reactChannel}`,
    'react/react.react-server$': `next/dist/compiled/react${reactChannel}/react.react-server`,
    'react-dom$': `next/dist/compiled/react-dom${reactChannel}`,
    'react/jsx-runtime$': `next/dist/compiled/react${reactChannel}/jsx-runtime`,
    'react/jsx-dev-runtime$': `next/dist/compiled/react${reactChannel}/jsx-dev-runtime`,
    'react/compiler-runtime$': `next/dist/compiled/react${reactChannel}/compiler-runtime`,
    'react-dom/client$': `next/dist/compiled/react-dom${reactChannel}/client`,
    // optimizations to ignore the legacy APIs in react-dom/server
    'react-dom/server$': `next/dist/build/webpack/alias/react-dom-server${reactChannel}.js`,
    'react-dom/static$': `next/dist/compiled/react-dom${reactChannel}/static.node`,
    // The same runtime bundle serves Turbopack and webpack builds, so the React
    // Flight bindings are not bundled. Both packages resolve to shims that load
    // the bindings from the sidecar files that the caller of the runtime
    // bundle selects (see `makeFlightSidecarConfig`).
    'react-server-dom-turbopack/client$': flightShim('client'),
    'react-server-dom-turbopack/server$': flightShim('server'),
    'react-server-dom-turbopack/server.node$': flightShim('server'),
    'react-server-dom-turbopack/static$': flightShim('static'),
    'react-server-dom-webpack/client$': flightShim('client'),
    'react-server-dom-webpack/server$': flightShim('server'),
    'react-server-dom-webpack/server.node$': flightShim('server'),
    'react-server-dom-webpack/static$': flightShim('static'),
    '@vercel/turbopack-ecmascript-runtime/browser/dev/hmr-client/hmr-client.ts':
      'next/dist/client/dev/noop-turbopack-hmr',
  }
}

const sharedExternals = [
  'styled-jsx',
  'styled-jsx/style',
  '@opentelemetry/api',
  'next/dist/compiled/@ampproject/toolbox-optimizer',
  'next/dist/compiled/edge-runtime',
  'next/dist/compiled/@edge-runtime/ponyfill',
  'next/dist/compiled/undici',
  'next/dist/compiled/raw-body',
  'next/dist/server/capsize-font-metrics.json',
  'critters',
  'next/dist/compiled/node-html-parser',
  'next/dist/compiled/compression',
  'next/dist/compiled/fast-jwt',
  'next/dist/compiled/@opentelemetry/api',
  'next/dist/compiled/@mswjs/interceptors/ClientRequest',
  'next/dist/compiled/ws',
]

const externalsMap = {
  './web/sandbox': 'next/dist/server/web/sandbox',
  'next/dist/compiled/next-devtools':
    'commonjs next/dist/next-devtools/dev-overlay.shim.js',
}

const externalsRegexMap = {
  '(.*)trace/tracer$': 'next/dist/server/lib/trace/tracer',
}

const devExternalTraceModules = new Set(['local-span-recorder', 'span-store'])

const bundleTypes = {
  app: {
    'app-page': path.join(
      __dirname,
      'dist/esm/server/route-modules/app-page/module.js'
    ),
    'app-route': path.join(
      __dirname,
      'dist/esm/server/route-modules/app-route/module.js'
    ),
  },
  pages: {
    pages: path.join(
      __dirname,
      'dist/esm/server/route-modules/pages/module.js'
    ),
    'pages-api': path.join(
      __dirname,
      'dist/esm/server/route-modules/pages-api/module.js'
    ),
  },
  server: {
    server: path.join(__dirname, 'dist/esm/server/next-server.js'),
  },
  'app-worker': {
    'use-cache-probe-worker': path.join(
      __dirname,
      'dist/esm/server/dev/use-cache-probe-worker.js'
    ),
    'dev-validation-worker': path.join(
      __dirname,
      'dist/esm/server/dev/dev-validation-worker.js'
    ),
  },
}

/**
 * Wraps each entry chunk in a function expression (`header` ... `footer`).
 *
 * The wrapper is added after minification (between
 * `PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE` and `PROCESS_ASSETS_STAGE_DEV_TOOLING`)
 * so that the minifier can't drop the parentheses around the function, and so
 * that source maps account for it. Keeping the function parenthesized
 * measurably reduced the cold `require()` time of these multi-MB bundles
 * compared to a bare function expression (presumably because V8 compiles
 * parenthesized functions eagerly instead of pre-parsing them first).
 */
function wrapEntryChunks(header, footer, test) {
  const stage = webpack.Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE + 50
  return [
    new webpack.BannerPlugin({
      raw: true,
      entryOnly: true,
      stage,
      test,
      banner: header,
    }),
    new webpack.BannerPlugin({
      raw: true,
      entryOnly: true,
      stage,
      test,
      footer: true,
      banner: footer,
    }),
  ]
}

const runtimeBundleTest = /\.runtime\.(dev|prod)\.js$/

// The React Flight bindings (`react-server-dom-{turbopack,webpack}`) are built
// as sidecar files next to the runtime bundles. A sidecar exports
// `function (require) {}`: the runtime bundle calls only the sidecar for the
// active bundler and passes a `require` that provides its own `react` /
// `react-dom` instances for the calling layer. The runtime bundle doesn't
// reference the sidecar files itself: `app-page/module.compiled.js` passes
// loaders for the active bundler's sidecars to its factory, so file tracing
// only sees those (see
// `src/server/route-modules/app-page/vendored/flight-select/`).
const flightSidecarDir = path.join(
  __dirname,
  'dist/esm/server/route-modules/app-page/vendored/flight-select/sidecar-entries'
)

// Every module a Flight sidecar may request from the injected `require`. Keep
// in sync with `flight-select/load-sidecar.js`.
const flightSidecarExternals = new Set([
  'react',
  'react-dom',
  'async_hooks',
  'crypto',
  'stream',
  'util',
])

class FlightSidecarExternalsCheckPlugin {
  apply(compiler) {
    compiler.hooks.compilation.tap(
      'FlightSidecarExternalsCheckPlugin',
      (compilation) => {
        compilation.hooks.finishModules.tap(
          'FlightSidecarExternalsCheckPlugin',
          (modules) => {
            for (const module of modules) {
              if (
                module instanceof webpack.ExternalModule &&
                !flightSidecarExternals.has(module.userRequest)
              ) {
                compilation.errors.push(
                  new webpack.WebpackError(
                    `React Flight sidecars may only require ${[
                      ...flightSidecarExternals,
                    ].join(', ')}, but "${module.userRequest}" is external. ` +
                      'Add it to `flightSidecarExternals` in ' +
                      'next-runtime.webpack-config.js and to ' +
                      '`flight-select/load-sidecar.js`.'
                  )
                )
              }
            }
          }
        )
      }
    )
  }
}

function makeFlightSidecarConfig({ dev, experimental }) {
  return {
    entry: {
      'flight-turbopack-server': path.join(
        flightSidecarDir,
        'turbopack-server.js'
      ),
      'flight-turbopack-client': path.join(
        flightSidecarDir,
        'turbopack-client.js'
      ),
      'flight-webpack-server': path.join(flightSidecarDir, 'webpack-server.js'),
      'flight-webpack-client': path.join(flightSidecarDir, 'webpack-client.js'),
    },
    target: 'node',
    mode:
      process.env.NEXT_DEBUG_INTERNALS === 'true'
        ? 'development'
        : dev
          ? 'development'
          : 'production',
    output: {
      path: path.join(__dirname, 'dist/compiled/next-server'),
      filename: `[name]${experimental ? '-experimental' : ''}.runtime.${
        dev ? 'dev' : 'prod'
      }.js`,
      library: { type: 'commonjs2' },
    },
    // Same as the runtime bundles (see below).
    devtool:
      process.env.NEXT_DEBUG_INTERNALS === 'true'
        ? 'source-map'
        : 'nosources-source-map',
    optimization:
      process.env.NEXT_DEBUG_INTERNALS === 'true'
        ? undefined
        : {
            moduleIds: 'named',
            minimize: true,
            concatenateModules: true,
            minimizer: [
              new webpack.SwcJsMinimizerRspackPlugin({
                minimizerOptions: {
                  compress: { defaults: true, conditionals: false },
                  mangle:
                    dev || process.env.NEXT_SERVER_NO_MANGLE ? false : true,
                },
              }),
            ],
          },
    plugins: [
      new DevToolsIgnoreListPlugin({ shouldIgnorePath }),
      new FlightSidecarExternalsCheckPlugin(),
      new webpack.DefinePlugin({
        'process.env.NODE_ENV': JSON.stringify(
          dev ? 'development' : 'production'
        ),
        'process.env.__NEXT_EXPERIMENTAL_REACT': JSON.stringify(!!experimental),
      }),
      // `require` is the function passed by the runtime bundle. The bundled
      // code's own `module` / `exports` are local to each call.
      ...wrapEntryChunks(
        'module.exports=(function(require){var module={exports:{}},exports=module.exports;',
        ';return module.exports});',
        runtimeBundleTest
      ),
    ],
    externals: {
      react: 'commonjs react',
      'react-dom': 'commonjs react-dom',
    },
  }
}

/**
 * @param {Object} options
 * @param {boolean} options.dev
 * @param {keyof typeof bundleTypes | 'flight'} options.bundleType
 * @param {boolean} options.experimental
 * @param {Partial<webpack.Configuration>} options.rest
 * @returns {webpack.Configuration}
 */
module.exports = ({ dev, bundleType, experimental, ...rest }) => {
  if (bundleType === 'flight') {
    return makeFlightSidecarConfig({ dev, experimental })
  }

  // The `app` and `pages` bundles serve Turbopack and webpack builds alike.
  // `module.compiled.js` (compiled by the user's bundler, which inlines
  // `process.env.TURBOPACK`) passes the bundler to the factory that wraps each
  // of these bundles, see `wrapEntryChunks` below. These bundles don't read
  // `process.env.TURBOPACK` at runtime: production servers of webpack builds
  // don't set it, and in Turbopack builds only the Turbopack runtime sets it
  // once it has loaded.
  const isRouteModuleBundle = bundleType === 'app' || bundleType === 'pages'

  /** @type {Record<string, string>} */
  let bundlerDefines
  if (isRouteModuleBundle) {
    bundlerDefines = {
      'process.turbopack': '__NEXT_IS_TURBOPACK__',
      'process.env.TURBOPACK': '__NEXT_IS_TURBOPACK__',
    }
  } else if (bundleType === 'app-worker') {
    // The dev workers are entry scripts spawned by `next dev`, which sets
    // `process.env.TURBOPACK`, and the workers inherit the parent env. They
    // read it at runtime.
    bundlerDefines = { 'process.turbopack': '!!process.env.TURBOPACK' }
  } else {
    // `server.runtime.prod.js` doesn't depend on the bundler.
    bundlerDefines = {
      'process.turbopack': 'undefined',
      'process.env.TURBOPACK': 'undefined',
    }
  }

  const externalHandler = ({ context, request, getResolve }, callback) => {
    ;(async () => {
      if (
        request.match(
          /next[/\\]dist[/\\]compiled[/\\](babel|webpack|source-map|semver|stacktrace-parser|@ampproject\/toolbox-optimizer)/
        )
      ) {
        callback(null, 'commonjs ' + request)
        return
      }

      if (request.match(/(server\/image-optimizer|experimental\/testmode)/)) {
        callback(null, 'commonjs ' + request)
        return
      }

      // The dev validation worker calls `installBindings()` /
      // `installCodeFrameSupport()` so its logged errors render source-mapped
      // code frames. Those pull in the native SWC binding graph (`build/swc` →
      // `trace` → `telemetry`), which isn't present under `dist/esm`. Resolve
      // it from the installed `next/dist` tree at runtime instead of bundling
      // it into the worker, exactly as the unbundled build worker loads it.
      // Scoped to the `app-worker` bundle; the probe worker in the same group
      // doesn't import it.
      if (
        bundleType === 'app-worker' &&
        request.match(/[\\/]build[\\/]swc(?:[\\/]install-bindings)?(?:\.js)?$/)
      ) {
        const resolve = getResolve()
        const resolved = await resolve(context, request)
        const relative = path.relative(
          path.join(__dirname, '..'),
          resolved.replace('esm' + path.sep, '')
        )
        callback(null, `commonjs ${relative}`)
        return
      }

      // Development runtimes can load more than one precompiled bundle in the
      // same Node.js realm. Resolve the recorder and its AsyncLocalStorage-backed
      // store through the installed Next.js package so every bundle uses the
      // same instances. Production runtimes keep these modules bundled.
      if (dev) {
        const requestBasename = path.basename(request, path.extname(request))
        if (devExternalTraceModules.has(requestBasename)) {
          const resolve = getResolve()
          const resolved = await resolve(context, request)
          const expected = path.join(
            __dirname,
            'dist',
            'esm',
            'server',
            'lib',
            'trace',
            `${requestBasename}.js`
          )

          if (path.normalize(resolved) === path.normalize(expected)) {
            callback(
              null,
              `commonjs next/dist/server/lib/trace/${requestBasename}`
            )
            return
          }
        }
      }

      if (request.match(/\.external(\.js)?$/)) {
        const resolve = getResolve()
        const resolved = await resolve(context, request)
        const relative = path.relative(
          path.join(__dirname, '..'),
          resolved.replace('esm' + path.sep, '')
        )
        callback(null, `commonjs ${relative}`)
      } else {
        const regexMatch = Object.keys(externalsRegexMap).find((regex) =>
          new RegExp(regex).test(request)
        )
        if (regexMatch) {
          return callback(null, 'commonjs ' + externalsRegexMap[regexMatch])
        }
        callback()
      }
    })()
  }

  const bundledReactChannel = experimental ? '-experimental' : ''

  const alias =
    bundleType === 'app' || bundleType === 'app-worker'
      ? makeAppAliases({ experimental })
      : {}

  return {
    entry: bundleTypes[bundleType],
    target: 'node',
    mode:
      process.env.NEXT_DEBUG_INTERNALS === 'true'
        ? 'development'
        : dev
          ? 'development'
          : 'production',
    output: {
      path: path.join(__dirname, 'dist/compiled/next-server'),
      filename: `[name]${experimental ? '-experimental' : ''}.runtime.${
        dev ? 'dev' : 'prod'
      }.js`,
      library: {
        type: 'commonjs2',
      },
    },
    // Every source in these bundles is ignore-listed (see `shouldIgnorePath`),
    // and Next.js never renders code frames for ignore-listed frames. Omitting
    // `sourcesContent` keeps source-mapped stack traces intact while cutting
    // tens of MB from the published package. Debuggers stepping into Next.js
    // internals won't have the original source embedded unless
    // `NEXT_DEBUG_INTERNALS=true` is set when building.
    devtool:
      process.env.NEXT_DEBUG_INTERNALS === 'true'
        ? 'source-map'
        : 'nosources-source-map',
    optimization:
      process.env.NEXT_DEBUG_INTERNALS === 'true'
        ? undefined
        : {
            moduleIds: 'named',
            minimize: true,
            concatenateModules: true,
            minimizer: [
              new webpack.SwcJsMinimizerRspackPlugin({
                minimizerOptions: {
                  compress: {
                    defaults: true,
                    // FIXME: compiler bug: wrongly merging two conditionals with different return values into one
                    // (in `prepareValidationInputsInPartialPrefetching`)
                    conditionals: false,
                  },
                  mangle:
                    dev || process.env.NEXT_SERVER_NO_MANGLE ? false : true,
                },
              }),
            ],
          },
    plugins: [
      new DevToolsIgnoreListPlugin({ shouldIgnorePath }),
      new webpack.DefinePlugin({
        'typeof window': JSON.stringify('undefined'),
        'process.env.NEXT_MINIMAL': JSON.stringify('true'),
        'this.serverOptions.experimentalTestProxy': JSON.stringify(false),
        'this.minimalMode': JSON.stringify(true),
        // Only inline __NEXT_DEV_SERVER in prod bundles (for dead-code
        // elimination). Dev bundles must keep it as a runtime check because
        // they're shared between `next dev` (where it's set) and `next build
        // --debug-prerender` (where it's not).
        ...(dev ? {} : { 'process.env.__NEXT_DEV_SERVER': JSON.stringify('') }),
        'process.env.NODE_ENV': JSON.stringify(
          dev ? 'development' : 'production'
        ),
        'process.env.__NEXT_EXPERIMENTAL_REACT': JSON.stringify(
          experimental ? true : false
        ),
        ...(bundleType === 'app' || bundleType === 'app-worker'
          ? { 'process.env.__NEXT_USE_NODE_STREAMS': JSON.stringify(true) }
          : {}),
        'process.env.NEXT_RUNTIME': JSON.stringify('nodejs'),
        ...bundlerDefines,
      }),
      // `module.exports = factory(isTurbopack, flightSidecars)`, memoized per
      // bundler so each bundler gets its own module instances, like separate
      // files would. `flightSidecars` holds the loaders of the active
      // bundler's React Flight sidecars, read by `flight-select/sidecars.js`
      // (only `app-page` uses them).
      ...(isRouteModuleBundle
        ? wrapEntryChunks(
            'var __next_instances__={};module.exports=(function(__NEXT_IS_TURBOPACK__,__NEXT_FLIGHT_SIDECARS__){__NEXT_IS_TURBOPACK__=!!__NEXT_IS_TURBOPACK__;if(__next_instances__[__NEXT_IS_TURBOPACK__])return __next_instances__[__NEXT_IS_TURBOPACK__];var module={exports:{}},exports=module.exports;',
            ';return __next_instances__[__NEXT_IS_TURBOPACK__]=module.exports});',
            runtimeBundleTest
          )
        : []),
      // The dev workers aren't loaded through `module.compiled.js`, so they
      // select the Flight sidecars themselves.
      bundleType === 'app-worker' &&
        new webpack.NormalModuleReplacementPlugin(
          /[\\/]flight-select[\\/]sidecars\.js$/,
          'worker-sidecars.js'
        ),
      !!process.env.ANALYZE &&
        new BundleAnalyzerPlugin({
          analyzerPort: calculateUniquePort(dev, experimental, bundleType),
          openAnalyzer: false,
          ...(process.env.CI
            ? {
                analyzerMode: 'static',
                reportFilename: path.join(
                  __dirname,
                  `dist/compiled/next-server/report.${dev ? 'dev' : 'prod'}-${
                    experimental ? 'experimental' : 'stable'
                  }-${bundleType}.html`
                ),
              }
            : {}),
        }),
    ].filter(Boolean),
    stats: {
      optimizationBailout: true,
    },
    resolve: {
      alias,
    },
    module: {
      rules: [
        { test: /\.m?js$/, loader: `source-map-loader`, enforce: `pre` },
        {
          include: [
            /[\\/]react-server\.node/,
            /server[\\/]dev[\\/]use-cache-probe-worker/,
          ],
          layer: 'react-server',
        },
        {
          include: /vendored[\\/]rsc[\\/]entrypoints/,
          resolve: {
            conditionNames: ['react-server', '...'],
            alias: {
              react$: `next/dist/compiled/react${bundledReactChannel}/react.react-server`,
              [`next/dist/compiled/react${bundledReactChannel}$`]: `next/dist/compiled/react${bundledReactChannel}/react.react-server`,
              'react/jsx-runtime$': `next/dist/compiled/react${bundledReactChannel}/jsx-runtime.react-server`,
              [`next/dist/compiled/react${bundledReactChannel}/jsx-runtime$`]: `next/dist/compiled/react${bundledReactChannel}/jsx-runtime.react-server`,
              'react/jsx-dev-runtime$': `next/dist/compiled/react${bundledReactChannel}/jsx-dev-runtime.react-server`,
              [`next/dist/compiled/react${bundledReactChannel}/jsx-dev-runtime$`]: `next/dist/compiled/react${bundledReactChannel}/jsx-dev-runtime.react-server`,
              'react/compiler-runtime$': `next/dist/compiled/react${bundledReactChannel}/compiler-runtime`,
              [`next/dist/compiled/react${bundledReactChannel}/compiler-runtime$`]: `next/dist/compiled/react${bundledReactChannel}/compiler-runtime`,
              'react-dom$': `next/dist/compiled/react-dom${bundledReactChannel}/react-dom.react-server`,
              [`next/dist/compiled/react-dom${bundledReactChannel}$`]: `next/dist/compiled/react-dom${bundledReactChannel}/react-dom.react-server`,
            },
          },
          layer: 'react-server',
        },
        {
          issuerLayer: 'react-server',
          resolve: {
            conditionNames: ['react-server', '...'],
            alias: {
              react$: `next/dist/compiled/react${bundledReactChannel}/react.react-server`,
              [`next/dist/compiled/react${bundledReactChannel}$`]: `next/dist/compiled/react${bundledReactChannel}/react.react-server`,
              'react-dom$': `next/dist/compiled/react-dom${bundledReactChannel}/react-dom.react-server`,
              [`next/dist/compiled/react-dom${bundledReactChannel}$`]: `next/dist/compiled/react-dom${bundledReactChannel}/react-dom.react-server`,
            },
          },
        },
      ],
    },
    externals: [
      ...sharedExternals,
      ...(bundleType === 'pages' ? pagesExternals : appExternals),
      externalsMap,
      externalHandler,
    ],
    ...rest,
  }
}

function calculateUniquePort(dev, experimental, bundleType) {
  const devOffset = dev ? 1000 : 0
  const experimentalOffset = experimental ? 40 : 0
  let bundleTypeOffset

  switch (bundleType) {
    case 'app':
      bundleTypeOffset = 1
      break
    case 'pages':
      bundleTypeOffset = 2
      break
    default:
      bundleTypeOffset = 3
  }

  return 8888 + devOffset + experimentalOffset + bundleTypeOffset
}
