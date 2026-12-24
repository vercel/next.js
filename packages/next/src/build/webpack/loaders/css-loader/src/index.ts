/*
  MIT License http://www.opensource.org/licenses/mit-license.php
  Author Tobias Koppers @sokra
*/
import type {
  AcceptedPlugin,
  Document,
  Postcss,
  Root,
  SourceMap,
} from 'postcss'
import type { webpack } from 'next/dist/compiled/webpack/webpack'
import type { Span } from '../../../../../trace'
import CssSyntaxError from './CssSyntaxError'
import Warning from '../../postcss-loader/src/Warning'
import { stringifyRequest } from '../../../stringify-request'

const moduleRegExp = /\.module\.\w+$/i

function getModulesOptions(
  rawOptions: {
    icss?: boolean
    esModule?: boolean
    modules?:
      | boolean
      | string
      | {
          compileType?: string
          auto?: boolean | RegExp | ((resourcePath: string) => boolean)
          mode?: string | ((resourcePath: string) => string)
          exportGlobals?: boolean
          localIdentName?: string
          localIdentContext?: string
          localIdentHashPrefix?: string
          localIdentRegExp?: RegExp
          namedExport?: boolean
          exportLocalsConvention?: string
          exportOnlyLocals?: boolean
          getLocalIdent?: (
            loaderContext: webpack.LoaderContext<{}>,
            localIdentName: string,
            exportName: string,
            options: {
              context: string
              hashPrefix: string
              regExp?: RegExp
            },
            meta?: { fontFamilyHash?: string }
          ) => string
        }
  },
  loaderContext: { resourcePath: string; rootContext: string }
) {
  const { resourcePath } = loaderContext

  if (typeof rawOptions.modules === 'undefined') {
    const isModules = moduleRegExp.test(resourcePath)

    if (!isModules) {
      return false as const
    }
  } else if (
    typeof rawOptions.modules === 'boolean' &&
    rawOptions.modules === false
  ) {
    return false as const
  }

  let modulesOptions: {
    compileType: string
    auto: boolean | RegExp | ((resourcePath: string) => boolean)
    mode: string | ((resourcePath: string) => string)
    exportGlobals: boolean
    localIdentName: string
    localIdentContext: string
    localIdentHashPrefix: string
    localIdentRegExp: RegExp | undefined
    namedExport: boolean
    exportLocalsConvention: string
    exportOnlyLocals: boolean
    getLocalIdent?: (
      loaderContext: webpack.LoaderContext<{}>,
      localIdentName: string,
      exportName: string,
      options: {
        context: string
        hashPrefix: string
        regExp?: RegExp
      },
      meta?: { fontFamilyHash?: string }
    ) => string
  } = {
    compileType: rawOptions.icss ? 'icss' : 'module',
    auto: true,
    mode: 'local',
    exportGlobals: false,
    localIdentName: '[hash:base64]',
    localIdentContext: loaderContext.rootContext,
    localIdentHashPrefix: '',
    localIdentRegExp: undefined,
    namedExport: false,
    exportLocalsConvention: 'asIs',
    exportOnlyLocals: false,
  }

  if (
    typeof rawOptions.modules === 'boolean' ||
    typeof rawOptions.modules === 'string'
  ) {
    modulesOptions.mode =
      typeof rawOptions.modules === 'string' ? rawOptions.modules : 'local'
  } else {
    if (rawOptions.modules) {
      if (typeof rawOptions.modules.auto === 'boolean') {
        const isModules =
          rawOptions.modules.auto && moduleRegExp.test(resourcePath)

        if (!isModules) {
          return false as const
        }
      } else if (rawOptions.modules.auto instanceof RegExp) {
        const isModules = rawOptions.modules.auto.test(resourcePath)

        if (!isModules) {
          return false as const
        }
      } else if (typeof rawOptions.modules.auto === 'function') {
        const isModule = rawOptions.modules.auto(resourcePath)

        if (!isModule) {
          return false as const
        }
      }

      if (
        rawOptions.modules.namedExport === true &&
        typeof rawOptions.modules.exportLocalsConvention === 'undefined'
      ) {
        modulesOptions.exportLocalsConvention = 'camelCaseOnly'
      }
    }

    modulesOptions = { ...modulesOptions, ...(rawOptions.modules || {}) }
  }

  if (typeof modulesOptions.mode === 'function') {
    modulesOptions.mode = modulesOptions.mode(loaderContext.resourcePath)
  }

  if (modulesOptions.namedExport === true) {
    if (rawOptions.esModule === false) {
      throw new Error(
        'The "modules.namedExport" option requires the "esModules" option to be enabled'
      )
    }

    if (modulesOptions.exportLocalsConvention !== 'camelCaseOnly') {
      throw new Error(
        'The "modules.namedExport" option requires the "modules.exportLocalsConvention" option to be "camelCaseOnly"'
      )
    }
  }

  return modulesOptions as Omit<typeof modulesOptions, 'mode'> & {
    mode: string
  }
}

function normalizeOptions(
  rawOptions: Parameters<typeof getModulesOptions>[0] & {
    url?: boolean | ((url: string, resourcePath: string) => boolean)
    import?:
      | boolean
      | ((
          url: string,
          media: string | undefined,
          resourcePath: string
        ) => boolean)
    sourceMap?: boolean
    importLoaders?: number | string | boolean
    fontLoader?: boolean
    deploymentId?: string
    postcss: () => Promise<{ postcss: Postcss }>
  },
  loaderContext: {
    resourcePath: string
    rootContext: string
    sourceMap?: boolean
    emitWarning(warning: Error): void
  }
) {
  if (rawOptions.icss) {
    loaderContext.emitWarning(
      new Error(
        'The "icss" option is deprecated, use "modules.compileType: "icss"" instead'
      )
    )
  }

  const modulesOptions = getModulesOptions(rawOptions, loaderContext)

  return {
    url: typeof rawOptions.url === 'undefined' ? true : rawOptions.url,
    import: typeof rawOptions.import === 'undefined' ? true : rawOptions.import,
    modules: modulesOptions,
    // TODO remove in the next major release
    icss: typeof rawOptions.icss === 'undefined' ? false : rawOptions.icss,
    sourceMap:
      typeof rawOptions.sourceMap === 'boolean'
        ? rawOptions.sourceMap
        : loaderContext.sourceMap,
    importLoaders:
      typeof rawOptions.importLoaders === 'string'
        ? parseInt(rawOptions.importLoaders, 10)
        : rawOptions.importLoaders,
    esModule:
      typeof rawOptions.esModule === 'undefined' ? true : rawOptions.esModule,
    fontLoader: rawOptions.fontLoader,
  }
}

export default async function loader(
  this: webpack.LoaderContext<Parameters<typeof normalizeOptions>[0]> & {
    currentTraceSpan: Span
  },
  content: string | Root | Document,
  map?:
    | Parameters<webpack.LoaderDefinitionFunction>[1]
    | ReturnType<SourceMap['toJSON']>,
  meta?: {
    ast?: {
      type: string
      version?: string
      root: Root | Document
    }
    exports?: {
      name: string
      value: string | Record<string, string | number | undefined>
    }[]
    fontFamilyHash?: string
  }
) {
  const rawOptions = this.getOptions()

  const plugins: AcceptedPlugin[] = []
  const callback = this.async()

  const loaderSpan = this.currentTraceSpan.traceChild('css-loader')

  loaderSpan
    .traceAsyncFn(async () => {
      let options: ReturnType<typeof normalizeOptions>

      try {
        options = normalizeOptions(rawOptions, this)
      } catch (error) {
        throw error
      }

      const { postcss } = await rawOptions.postcss()

      const {
        shouldUseModulesPlugins,
        shouldUseImportPlugin,
        shouldUseURLPlugin,
        shouldUseIcssPlugin,
        getPreRequester,
        getExportCode,
        getFilter,
        getImportCode,
        getModuleCode,
        getModulesPlugins,
        normalizeSourceMap,
        sort,
      } = require('./utils') as typeof import('./utils')

      const { icssParser, importParser, urlParser } =
        require('./plugins') as typeof import('./plugins')

      const replacements: {
        replacementName: string
        importName: string
        localName?: string
        hash?: string
        needQuotes?: boolean
      }[] = []
      // if it's a font loader next-font-loader will have exports that should be exported as is
      const exports: {
        name: string
        value: string | Record<string, string | number | undefined>
      }[] = options.fontLoader ? meta!.exports! : []

      if (shouldUseModulesPlugins(options)) {
        plugins.push(...getModulesPlugins(options, this, meta))
      }

      const importPluginImports: {
        type: string
        importName: string
        url: string
        index: number
      }[] = []
      const importPluginApi: {
        url?: string
        importName?: string
        media?: string
        index: number
      }[] = []

      if (shouldUseImportPlugin(options)) {
        const resolver = this.getResolve({
          conditionNames: ['style'],
          extensions: ['.css'],
          mainFields: ['css', 'style', 'main', '...'],
          mainFiles: ['index', '...'],
          restrictions: [/\.css$/i],
        })

        plugins.push(
          importParser({
            imports: importPluginImports,
            api: importPluginApi,
            context: this.context,
            rootContext: this.rootContext,
            filter: getFilter(options.import, this.resourcePath),
            resolver,
            urlHandler: (url) =>
              stringifyRequest(
                this,
                getPreRequester(this)(options.importLoaders) + url
              ),
          })
        )
      }

      const urlPluginImports: {
        type: string
        importName: string
        url: string
        index: number
      }[] = []

      if (shouldUseURLPlugin(options)) {
        const urlResolver = this.getResolve({
          conditionNames: ['asset'],
          mainFields: ['asset'],
          mainFiles: [],
          extensions: [],
        })

        plugins.push(
          urlParser({
            imports: urlPluginImports,
            replacements,
            context: this.context,
            rootContext: this.rootContext,
            filter: getFilter(options.url, this.resourcePath),
            resolver: urlResolver,
            urlHandler: (url: string) => stringifyRequest(this, url),
            deploymentId: rawOptions.deploymentId,
          })
        )
      }

      const icssPluginImports: {
        type: string
        importName: string
        url: string
        icss: boolean
        index: number
      }[] = []
      const icssPluginApi: {
        importName: string
        dedupe: boolean
        index: number
      }[] = []

      if (shouldUseIcssPlugin(options)) {
        const icssResolver = this.getResolve({
          conditionNames: ['style'],
          extensions: [],
          mainFields: ['css', 'style', 'main', '...'],
          mainFiles: ['index', '...'],
        })

        plugins.push(
          icssParser({
            imports: icssPluginImports,
            api: icssPluginApi,
            replacements,
            exports,
            context: this.context,
            rootContext: this.rootContext,
            resolver: icssResolver,
            urlHandler: (url: string) =>
              stringifyRequest(
                this,
                getPreRequester(this)(options.importLoaders) + url
              ),
          })
        )
      }

      // Reuse CSS AST (PostCSS AST e.g 'postcss-loader') to avoid reparsing
      if (meta) {
        const { ast } = meta

        if (ast && ast.type === 'postcss') {
          content = ast.root
          loaderSpan.setAttribute('astUsed', 'true')
        }
      }

      const { resourcePath } = this

      let result

      try {
        result = await postcss(plugins).process(content, {
          from: resourcePath,
          to: resourcePath,
          map: options.sourceMap
            ? {
                prev: map ? normalizeSourceMap(map, resourcePath) : undefined,
                inline: false,
                annotation: false,
              }
            : false,
        })
      } catch (error: any) {
        if (error.file) {
          this.addDependency(error.file)
        }

        throw error.name === 'CssSyntaxError'
          ? new CssSyntaxError(error)
          : error
      }

      for (const warning of result.warnings()) {
        this.emitWarning(new Warning(warning))
      }

      const imports: {
        type?: string
        importName: string
        url: string
        icss?: boolean
        index?: number
      }[] = [
        ...icssPluginImports.sort(sort),
        ...importPluginImports.sort(sort),
        ...urlPluginImports.sort(sort),
      ]

      const api = [...importPluginApi.sort(sort), ...icssPluginApi.sort(sort)]

      if (!options.modules || options.modules.exportOnlyLocals !== true) {
        imports.unshift({
          importName: '___CSS_LOADER_API_IMPORT___',
          url: stringifyRequest(this, require.resolve('./runtime/api')),
        })
      }

      const importCode = getImportCode(imports, options)
      const moduleCode = getModuleCode(result, api, replacements, options, this)
      const exportCode = getExportCode(exports, replacements, options)

      return `${importCode}${moduleCode}${exportCode}`
    })
    .then(
      (code: string) => {
        callback(null, code)
      },
      (err: Error) => {
        callback(err)
      }
    )
}
