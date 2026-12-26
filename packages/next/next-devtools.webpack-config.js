const path = require('path')
const webpack = require('@rspack/core')
const MODERN_BROWSERSLIST_TARGET = require('./src/shared/lib/modern-browserslist-target')
const DevToolsIgnoreListPlugin = require('./webpack-plugins/devtools-ignore-list-plugin')

// The overlay imports a few modules outside src/next-devtools. Catch new
// imports at build time instead of silently reusing a stale overlay later.
function checkDevtoolsInputs(compiler) {
  const inputs = require('./turbo.json').tasks['build:devtools'].inputs
  const matches = require('picomatch')(inputs)
  compiler.hooks.afterCompile.tap('CheckDevtoolsInputs', (compilation) => {
    for (const file of compilation.fileDependencies) {
      const relative = path.relative(__dirname, file).split(path.sep).join('/')
      if (relative.startsWith('src/') && !matches(relative)) {
        throw new Error(
          `Add ${relative} to build:devtools inputs in packages/next/turbo.json`
        )
      }
    }
  })
}

function shouldIgnorePath(modulePath) {
  // For consumers, everything will be considered 3rd party dependency if they use
  // the bundles we produce here.
  // In other words, this is all library code and should therefore be ignored.
  return true
}

/**
 * @param {Object} options
 * @param {boolean} options.dev
 * @param {Partial<webpack.Configuration>} options.rest
 * @returns {webpack.Configuration}
 */
module.exports = ({ dev, ...rest }) => {
  // The overlay builds before dist exists. Resolve the checked-in copies that
  // copy_ncced would otherwise have to finish installing first.
  const compiled = path.join(__dirname, 'src/compiled')

  const target = `browserslist:${MODERN_BROWSERSLIST_TARGET.join(', ')}`

  return {
    entry: path.join(__dirname, 'src/next-devtools/entrypoint.ts'),
    target,
    mode: dev ? 'development' : 'production',
    output: {
      path: path.join(__dirname, 'dist/compiled/next-devtools'),
      filename: `index.js`,
      iife: false,
      library: {
        type: 'commonjs-static',
      },
    },
    // Every source in this bundle is ignore-listed (see `shouldIgnorePath`),
    // so omit `sourcesContent` unless `NEXT_DEBUG_INTERNALS=true`.
    devtool:
      process.env.NEXT_DEBUG_INTERNALS === 'true'
        ? 'source-map'
        : 'nosources-source-map',
    optimization: {
      moduleIds: 'named',
      minimize: true,
      concatenateModules: true,
      minimizer: [
        new webpack.SwcJsMinimizerRspackPlugin({
          minimizerOptions: {
            mangle: dev || process.env.NEXT_SERVER_NO_MANGLE ? false : true,
          },
        }),
      ],
    },
    plugins: [
      !dev && checkDevtoolsInputs,
      new DevToolsIgnoreListPlugin({ shouldIgnorePath }),
    ].filter(Boolean),
    stats: {
      optimizationBailout: true,
    },
    resolve: {
      alias: {
        // Absolute paths keep the overlay on one copy of React.
        'next/dist/compiled': compiled,
        react: path.join(compiled, 'react'),
        'react-dom$': path.join(compiled, 'react-dom'),
        'react-dom/client$': path.join(compiled, 'react-dom/client'),
        'react-is$': path.join(compiled, 'react-is'),
        scheduler$: path.join(compiled, 'scheduler'),
      },
      extensions: ['.ts', '.tsx', '.js', '.json'],
    },
    module: {
      rules: [
        { test: /\.m?js$/, extractSourceMap: true },
        {
          test: /\.(ts|tsx)$/,
          exclude: [/node_modules/],
          loader: 'builtin:swc-loader',
          /** @type {import('@rspack/core').SwcLoaderOptions} */
          options: {
            env: {
              targets: MODERN_BROWSERSLIST_TARGET,
            },
            jsc: {
              parser: {
                syntax: 'typescript',
                tsx: true,
              },
              transform: {
                react: {
                  development: dev,
                  runtime: 'automatic',
                  // TODO: Fast Refresh
                  // refresh: dev,
                },
              },
            },
          },
          type: 'javascript/auto',
        },
        {
          test: /\.(ts|tsx)$/,
          exclude: [/node_modules/],
          loader: 'babel-loader',
          options: {
            plugins: [
              [
                'babel-plugin-react-compiler',
                /**
                 * @type {import('babel-plugin-react-compiler').PluginOptions}
                 */
                ({
                  environment: {
                    enableNameAnonymousFunctions: dev,
                  },
                }),
              ],
              ['@babel/plugin-syntax-typescript', { isTSX: true }],
            ],
            sourceMaps: true,
          },
          type: 'javascript/auto',
        },
        {
          test: /\.css$/,
          use: [
            {
              loader: 'style-loader',
              options: {
                // Explicitly set the injectType to 'styleTag' which is also the default behavior.
                // We've experienced `singletonStyleTag` that the later updated styles not being applied.
                // Keep using `styleTag` to ensure when new styles injected the style can also be updated.
                injectType: 'styleTag',
                insert:
                  require.resolve('./src/build/webpack/loaders/devtool/devtool-style-inject.js'),
              },
            },
            { loader: 'css-loader', options: { sourceMap: false } },
          ],
        },
      ],
    },
    externals: [],
    experiments: {},
    ...rest,
  }
}
