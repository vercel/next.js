// taskr babel plugin with Babel 7 support
// https://github.com/lukeed/taskr/pull/305

const MODERN_BROWSERSLIST_TARGET = require('./src/shared/lib/modern-browserslist-target')

const path = require('path')

const transform = require('@swc/core').transform
const { inlineConstEnums } = require('./taskfile-const-enum')

module.exports = function (task) {
  task.plugin(
    'swc',
    {},
    function* (
      file,
      serverOrClient,
      {
        stripExtension,
        interopClientDefaultExport = false,
        esm = false,
        dev = false,
      } = {}
    ) {
      // Don't compile .d.ts
      if (
        file.base.endsWith('.d.ts') ||
        file.base.endsWith('.json') ||
        file.base.endsWith('.jsonc') ||
        file.base.endsWith('.woff2')
      )
        return

      const isClient = serverOrClient === 'client'
      /** @type {import('@swc/core').Options} */
      const swcClientOptions = {
        module: esm
          ? {
              type: 'es6',
            }
          : {
              type: 'commonjs',
              ignoreDynamic: true,
              exportInteropAnnotation: true,
            },
        env: {
          targets: MODERN_BROWSERSLIST_TARGET,
        },
        jsc: {
          loose: true,
          externalHelpers: true,
          parser: {
            syntax: 'typescript',
            dynamicImport: true,
            importAttributes: true,
            tsx: file.base.endsWith('.tsx'),
          },
          experimental: {
            keepImportAttributes: esm,
          },
          transform: {
            react: {
              runtime: 'automatic',
              pragmaFrag: 'React.Fragment',
              throwIfNamespace: true,
              development: false,
              useBuiltins: true,
            },
          },
        },
      }

      /** @type {import('@swc/core').Options} */
      const swcServerOptions = {
        module: esm
          ? {
              type: 'es6',
            }
          : {
              type: 'commonjs',
              ignoreDynamic: true,
              exportInteropAnnotation: true,
            },
        env: {
          targets: {
            // Ideally, should be same version defined in packages/next/package.json#engines
            // Currently a few minors behind due to babel class transpiling
            // which fails "test/production/mixed-ssg-serverprops-error/test/index.test.js"
            node: '16.8.0',
          },
        },
        jsc: {
          loose: true,
          // Do not enable external helpers on server-side files build
          // _is_native_function helper is not compatible with edge runtime (need investigate)
          externalHelpers: false,
          parser: {
            syntax: 'typescript',
            dynamicImport: true,
            importAttributes: true,
            tsx: file.base.endsWith('.tsx'),
          },
          experimental: {
            keepImportAttributes: esm,
          },
          transform: {
            react: {
              runtime: 'automatic',
              pragmaFrag: 'React.Fragment',
              throwIfNamespace: true,
              development: false,
              useBuiltins: true,
            },
          },
        },
      }

      const swcOptions = isClient ? swcClientOptions : swcServerOptions

      const filePath = path.join(file.dir, file.base)
      const fullFilePath = path.join(__dirname, filePath)
      const distFilePath = path.dirname(
        // we must strip src from filePath as it isn't carried into
        // the dist file path
        path.join(
          __dirname,
          esm ? 'dist/esm' : 'dist',
          filePath.replace(/^src[/\\]/, '')
        )
      )

      const options = {
        filename: path.join(file.dir, file.base),
        sourceMaps: true,
        // Every compiled source is ignore-listed below, and Next.js never
        // renders code frames for ignore-listed frames. Omit `sourcesContent`
        // unless `NEXT_DEBUG_INTERNALS=true` (matching next-runtime bundles).
        inlineSourcesContent: process.env.NEXT_DEBUG_INTERNALS === 'true',
        sourceFileName: path.relative(distFilePath, fullFilePath),

        ...swcOptions,
      }

      const rawSource = file.data.toString('utf-8')
      // Only inline const enums for non-watch client/shared builds (`isClient && !dev`):
      // - Watch mode (`dev: true`) rebuilds directories independently, so inlining
      //   across directories would leave stale values when editing a shared enum.
      // - Server/build files (`!isClient`) do not ship to browser bundles and keep
      //   identical module traces across both `pnpm build` and `pnpm dev`.
      const source =
        isClient && !dev ? inlineConstEnums(rawSource, fullFilePath) : rawSource
      const output = yield transform(source, options)
      const ext = path.extname(file.base)

      // Replace `.ts|.tsx` with `.js` in files with an extension
      if (ext) {
        const extRegex = new RegExp(ext.replace('.', '\\.') + '$', 'i')
        // Remove the extension if stripExtension is enabled or replace it with `.js`
        file.base = file.base.replace(
          extRegex,
          stripExtension ? '' : `.${ext === '.mts' ? 'm' : ''}js`
        )
      }

      if (output.map) {
        if (interopClientDefaultExport && !esm) {
          output.code += `
if ((typeof exports.default === 'function' || (typeof exports.default === 'object' && exports.default !== null)) && typeof exports.default.__esModule === 'undefined') {
  Object.defineProperty(exports.default, '__esModule', { value: true });
  Object.assign(exports.default, exports);
  module.exports = exports.default;
}
`
        }

        const map = `${file.base}.map`

        output.code += Buffer.from(`\n//# sourceMappingURL=${map}`)

        const sourceMapPayload = JSON.parse(output.map)
        if ('ignoreList' in sourceMapPayload) {
          throw new Error(
            'SWC already sets an ignoreList. We may no longer need to manually set ignoreList.'
          )
        }
        // ignore-list everything
        sourceMapPayload.ignoreList = sourceMapPayload.sources.map(
          (source, sourceIndex) => {
            return sourceIndex
          }
        )
        if (process.env.NEXT_DEBUG_INTERNALS !== 'true') {
          // Keep empty placeholders rather than omitting `sourcesContent` so
          // Turbopack's `resolve_source_map_sources` skips disk lookups for
          // unpublished `src/` paths during `next dev`.
          sourceMapPayload.sourcesContent = sourceMapPayload.sources.map(
            () => ''
          )
        }

        // add sourcemap to `files` array
        this._.files.push({
          base: map,
          dir: file.dir,
          data: Buffer.from(JSON.stringify(sourceMapPayload)),
        })
      }

      file.data = Buffer.from(setNextVersion(output.code))
    }
  )
}

function setNextVersion(code) {
  return code
    .replace(
      /process\.env\.__NEXT_VERSION/g,
      `"${require('./package.json').version}"`
    )
    .replace(
      /process\.env\.__NEXT_REQUIRED_NODE_VERSION_RANGE/g,
      `"${require('./package.json').engines.node}"`
    )
    .replace(
      /process\.env\.REQUIRED_APP_REACT_VERSION/,
      `"${
        require('../../package.json').devDependencies[
          'react-server-dom-webpack'
        ]
      }"`
    )
}
