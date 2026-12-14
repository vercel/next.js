import type { Channel as Ipc } from '../types'
import { dirname, resolve as pathResolve } from 'path'
import {
  StackFrame,
  parse as parseStackTrace,
} from '../compiled/stacktrace-parser'
import { structuredError } from '../error'
import {
  getReadEnvVariables,
  normalizeEmittedFileName,
  type IpcInfoMessage,
  type IpcRequestMessage,
  type TransformIpc,
} from './transforms'
import {
  evaluateBundle,
  type ImportModuleResult,
} from './webpack-loaders-runtime'
import fs from 'fs'
import path from 'path'
import { absolutify, contextify, createHash } from './webpack-loaders-utils'
import { fileURLToPath } from 'url'
import { parse as parseQuery } from 'querystring'
import { createRequire } from 'module'
import { types } from 'util'

export type { IpcInfoMessage, IpcRequestMessage } from './transforms'

const contextRelativePaths = new Map<string, string>()

// Build dependencies are reported relative to the context directory, which keeps them portable
// task inputs and lets transforms by the same loaders share one tracking task.
function contextRelative(filename: string): string {
  let relative = contextRelativePaths.get(filename)
  if (relative === undefined) {
    relative = path.relative(contextDir, filename) || '.'
    contextRelativePaths.set(filename, relative)
  }
  return relative
}

const nodeModulesSegment = `${path.sep}node_modules${path.sep}`

// Purely lexical package root inside `node_modules` (e.g. `.../node_modules/pkg` or
// `.../node_modules/@scope/pkg`). Returns `null` for files outside `node_modules`.
function nodeModulesPackage(
  filename: string
): { root: string; subpath: string } | null {
  const index = filename.lastIndexOf(nodeModulesSegment)
  if (index === -1) return null
  const subpath = filename.slice(index + nodeModulesSegment.length)
  const firstSep = subpath.indexOf(path.sep)
  if (firstSep === -1) return null
  let packageEnd = firstSep
  if (subpath.startsWith('@')) {
    const secondSep = subpath.indexOf(path.sep, firstSep + 1)
    if (secondSep === -1) return null
    packageEnd = secondSep
  }
  return {
    root: filename.slice(0, index + nodeModulesSegment.length + packageEnd),
    subpath,
  }
}

type LoaderConfig =
  | string
  | {
      loader: string
      options: { [k: string]: unknown }
    }

const {
  runLoaders,
}: typeof import('loader-runner') = require('@vercel/turbopack/loader-runner')

const contextDir = process.cwd()

type ModuleChildEdges = {
  childCount: number
  packageManifests: string[]
  requests: Array<[string, [string, string, string]]>
}
const moduleChildEdgesCache = new WeakMap<NodeJS.Module, ModuleChildEdges>()

// Reconstructs cached CommonJS child requests following webpack's
// FileSystemInfo.resolveBuildDependencies without hooking Node's module resolver.
// Node only appends to `children`, so the result stays valid until another child is added.
function moduleChildEdges(
  loadedModule: NodeJS.Module,
  filename: string
): ModuleChildEdges {
  const children = loadedModule.children ?? []
  const cached = moduleChildEdgesCache.get(loadedModule)
  if (cached?.childCount === children.length) return cached
  const edges: ModuleChildEdges = {
    childCount: children.length,
    packageManifests: [],
    requests: [],
  }
  const lookupPath = path.dirname(filename)
  const relativeLookupPath = contextRelative(lookupPath)
  const parentPackage = nodeModulesPackage(filename)
  for (const child of children) {
    if (!child.filename) continue
    const childPackage = nodeModulesPackage(child.filename)
    const isPackageChild =
      childPackage !== null &&
      childPackage.root !== parentPackage?.root &&
      Boolean(
        loadedModule.paths?.some((modulePath) =>
          child.filename.startsWith(`${modulePath}${path.sep}`)
        )
      )
    let request: string
    if (isPackageChild) {
      edges.packageManifests.push(path.join(childPackage.root, 'package.json'))
      request = childPackage.subpath
    } else {
      request = path.relative(lookupPath, child.filename)
      if (
        !path.isAbsolute(request) &&
        !request.startsWith(`..${path.sep}`) &&
        request !== '..'
      ) {
        request = `./${request}`
      }
    }
    if (path.sep !== '/') {
      request = request.replaceAll(path.sep, '/')
    }
    const expected = contextRelative(child.filename)
    edges.requests.push([
      `${relativeLookupPath}\0${request}\0${expected}`,
      [relativeLookupPath, request, expected],
    ])
  }
  moduleChildEdgesCache.set(loadedModule, edges)
  return edges
}

const LogType = Object.freeze({
  error: 'error',
  warn: 'warn',
  info: 'info',
  log: 'log',
  debug: 'debug',

  trace: 'trace',

  group: 'group',
  groupCollapsed: 'groupCollapsed',
  groupEnd: 'groupEnd',

  profile: 'profile',
  profileEnd: 'profileEnd',

  time: 'time',

  clear: 'clear',
  status: 'status',
})

// webpack's PATH_QUERY_REGEXP, which parses loaders without a fragment.
const LOADER_PATH_AND_OPTIONS = /^((?:\0.|[^?\0])*)(\?.*)?$/s

const loaderFlag = 'LOADER_EXECUTION'

const cutOffByFlag = (stack: string, flag: string): string => {
  const errorStack = stack.split('\n')
  for (let i = 0; i < errorStack.length; i++) {
    if (errorStack[i].includes(flag)) {
      errorStack.length = i
    }
  }
  return errorStack.join('\n')
}

/**
 * @param stack stack trace
 * @returns stack trace without the loader execution flag included
 */
const cutOffLoaderExecution = (stack: string): string =>
  cutOffByFlag(stack, loaderFlag)

class DummySpan {
  traceChild() {
    return new DummySpan()
  }

  traceFn<T>(fn: (span: DummySpan) => T): T {
    return fn(this)
  }

  async traceAsyncFn<T>(fn: (span: DummySpan) => T | Promise<T>): Promise<T> {
    return await fn(this)
  }

  stop() {
    return
  }
}

type ResolveOptions = {
  dependencyType?: string
  alias?: Record<string, string[]> | unknown[]
  aliasFields?: string[]
  cacheWithContext?: boolean
  conditionNames?: string[]
  descriptionFiles?: string[]
  enforceExtension?: boolean
  extensionAlias?: Record<string, string[]>
  extensions?: string[]
  fallback?: Record<string, string[]>
  mainFields?: string[]
  mainFiles?: string[]
  exportsFields?: string[]
  modules?: string[]
  plugins?: unknown[]
  symlinks?: boolean
  unsafeCache?: boolean
  useSyncFileSystemCalls?: boolean
  preferRelative?: boolean
  preferAbsolute?: boolean
  restrictions?: unknown[]
  roots?: string[]
  importFields?: string[]
}

interface EmittedAsset {
  file: string
  content: string | { binary: string }
}

const transform = (
  ipc: TransformIpc,
  content: string | { binary: string },
  name: string,
  query: string,
  loaders: LoaderConfig[],
  target: string,
  mode: 'development' | 'production',
  sourceMap: boolean,
  inputSourceMap: Record<string, unknown> | null
): Promise<{
  source: string | { binary: string } | null
  map?: string
  assets: EmittedAsset[]
}> => {
  return new Promise((resolve, reject) => {
    const resource = pathResolve(contextDir, name)
    const resourceDir = dirname(resource)
    const nodeRequire = createRequire(path.join(contextDir, 'package.json'))
    const loaderLookupPaths = [contextDir, resourceDir]
    const relativeResourceDir = contextRelative(resourceDir)
    const loaderLookupRelativePaths =
      relativeResourceDir === '.' ? ['.'] : ['.', relativeResourceDir]
    const loaderResolutions: Array<[string[], string, string]> = []
    const resolvedLoaders = loaders.map((config) => {
      const { loader, options = {} } =
        typeof config === 'string' ? { loader: config, options: {} } : config
      // Like webpack's loader parsing, only an unescaped `?` starts options: a `#` may be part
      // of the path. Requests generated from remainingRequest escape characters with NUL.
      const match = LOADER_PATH_AND_OPTIONS.exec(loader)
      const loaderPath = (match ? match[1] : loader).replace(/\0(.)/gs, '$1')
      const suffix = match?.[2] ?? ''
      const resolvedPath = nodeRequire.resolve(loaderPath, {
        paths: loaderLookupPaths,
      })
      loaderResolutions.push([
        loaderLookupRelativePaths,
        loaderPath,
        contextRelative(resolvedPath),
      ])
      return {
        loader: resolvedPath,
        // Preserve string options: this.query and generated requests depend on their spelling,
        // not just getOptions(). Without any, keep `{}` so that this.query stays an object.
        options:
          Object.keys(options).length || !suffix
            ? options
            : suffix.slice(1).replace(/\0(.)/gs, '$1'),
        type: resolvedPath.endsWith('.mjs') ? 'module' : undefined,
      }
    })
    const buildDependencies = new Set(
      resolvedLoaders.map((loader) => loader.loader)
    )
    const buildDependencyRequests = new Map<string, string | null>()
    const addBuildDependency = (dependency: string) => {
      if (buildDependencyRequests.has(dependency)) return
      let resolved: string | null = null
      if (!/[\\/]$/.test(dependency) && !dependency.endsWith('.mjs')) {
        try {
          // Node resolution is only used to inspect the runtime cache. Rust tracks the request,
          // classifies filesystem inputs, and reports unresolved dependencies.
          resolved = nodeRequire.resolve(dependency)
        } catch {}
      }
      buildDependencyRequests.set(dependency, resolved)
    }
    const emittedAssets = new Map<string, EmittedAsset>()

    const logs: Array<{
      time: number
      logType: string
      args: unknown[]
      trace: StackFrame[] | undefined
    }> = []

    let loaderContext: any
    runLoaders(
      {
        // Escape `#` and `?` in the path, like loader-runner does, so they aren't parsed as
        // query or fragment delimiters.
        resource: resource.replace(/[?#]/g, '\0$&') + query,
        context: (loaderContext = {
          version: 2,
          _module: {
            // For debugging purpose, if someone find context is not full compatible to
            // webpack they can guess this comes from turbopack
            __reserved: 'TurbopackContext',
            userRequest: contextify(
              contextDir,
              resource + query.replace(/\0(.)/gs, '$1')
            ),
          },
          currentTraceSpan: new DummySpan(),
          rootContext: contextDir,
          target,
          mode,
          sourceMap,
          emitFile(name: string, content: string | Buffer) {
            if (typeof name !== 'string') {
              throw new TypeError(
                'emitFile(name, content): name must be a string'
              )
            }
            if (typeof content !== 'string' && !Buffer.isBuffer(content)) {
              throw new TypeError(
                'emitFile(name, content): content must be a string or Buffer'
              )
            }
            const file = normalizeEmittedFileName(name)
            // Re-insert so iteration order reflects last-write order even for
            // path aliases that only resolve to the same target on the Rust side.
            emittedAssets.delete(file)
            emittedAssets.set(file, {
              file,
              content: Buffer.isBuffer(content)
                ? { binary: content.toString('base64') }
                : content,
            })
          },
          utils: { absolutify, contextify, createHash },
          getOptions(schema?: any) {
            const entry = loaderContext.loaders[loaderContext.loaderIndex]
            let options = entry.options
            if (typeof options === 'string') {
              if (options.startsWith('{') && options.endsWith('}')) {
                try {
                  // Match the formatting metadata added by webpack's JSON parser.
                  const [, newline = '\n', indent = '  '] =
                    options === '{}'
                      ? []
                      : /^\{((?:\r?\n)+)([\s\t]*)/.exec(options) || ['', '', '']
                  options = JSON.parse(options)
                  options[Symbol.for('newline')] = newline
                  options[Symbol.for('indent')] = indent
                } catch (err) {
                  throw new Error(
                    `Cannot parse string options: ${(err as Error).message}`
                  )
                }
              } else {
                options = parseQuery(options, '&', '=', { maxKeys: 0 })
              }
            }
            options ??= {}
            if (schema) {
              const {
                validate,
              }: typeof import('schema-utils') = require('@vercel/turbopack/schema-utils')
              let name = 'Loader'
              let baseDataPath = 'options'
              const match = schema.title && /^(.+) (.+)$/.exec(schema.title)
              if (match) {
                name = match[1]
                baseDataPath = match[2]
              }
              validate(schema, options, { name, baseDataPath })
            }
            return options
          },
          addBuildDependency,
          fs: {
            readdir(p: fs.PathLike, optionsOrCb: any, maybeCb?: any) {
              // Subscribe before reading, including when the directory is missing.
              // Node supplies the actual entries, options and filesystem errors.
              if (typeof p === 'string' && !path.isAbsolute(p)) {
                p = pathResolve(fs.realpathSync('.'), p)
              }
              const directory =
                p instanceof URL ? fileURLToPath(p) : p.toString()
              const recursive =
                typeof optionsOrCb === 'object' &&
                optionsOrCb?.recursive === true
              ipc
                .sendRequest({
                  type: 'trackDirectoryRead',
                  directory,
                  recursive,
                })
                .then(
                  () => {
                    if (typeof optionsOrCb === 'function') {
                      fs.readdir(p, optionsOrCb)
                    } else {
                      fs.readdir(p, optionsOrCb, maybeCb)
                    }
                  },
                  (err) => ipc.sendError(err)
                )
            },
            stat(
              p: fs.PathLike,
              optionsOrCallback:
                | fs.StatOptions
                | undefined
                | ((
                    err: NodeJS.ErrnoException | null,
                    stats: fs.Stats | fs.BigIntStats
                  ) => void),
              callback?: (
                err: NodeJS.ErrnoException | null,
                stats: fs.Stats | fs.BigIntStats
              ) => void
            ) {
              const file = p instanceof URL ? fileURLToPath(p) : p.toString()
              ipc
                .sendRequest({
                  type: 'trackFileStat',
                  file,
                })
                .then(
                  () => {
                    if (typeof optionsOrCallback === 'function') {
                      fs.stat(p, optionsOrCallback)
                    } else {
                      fs.stat(p, optionsOrCallback, callback!)
                    }
                  },
                  (err) => ipc.sendError(err)
                )
            },
            readFile(p: string, optionsOrCb: any, maybeCb: any) {
              ipc
                .sendRequest({
                  type: 'trackFileRead',
                  file: p,
                })
                .then(
                  () => {
                    fs.readFile(p, optionsOrCb, maybeCb)
                  },
                  (err) => {
                    ipc.sendError(err)
                    // sendError is going to stop the process, no need to call callback
                  }
                )
            },
          },
          resolve(
            lookupPath: string,
            request: string,
            callback: (err?: Error, result?: string) => void
          ) {
            return this.getResolve()(lookupPath, request, callback)
          },
          getResolve: (options: ResolveOptions = {}) => {
            const rustOptions = {
              aliasFields: undefined as undefined | string[],
              conditionNames: undefined as undefined | string[],
              noPackageJson: false,
              extensions: undefined as undefined | string[],
              mainFields: undefined as undefined | string[],
              noExportsField: false,
              mainFiles: undefined as undefined | string[],
              noModules: false,
              preferRelative: false,
            }
            if (options.alias) {
              if (!Array.isArray(options.alias) || options.alias.length > 0) {
                throw new Error('alias resolve option is not supported')
              }
            }
            if (options.aliasFields) {
              if (!Array.isArray(options.aliasFields)) {
                throw new Error('aliasFields resolve option must be an array')
              }
              rustOptions.aliasFields = options.aliasFields
            }
            if (options.conditionNames) {
              if (!Array.isArray(options.conditionNames)) {
                throw new Error(
                  'conditionNames resolve option must be an array'
                )
              }
              rustOptions.conditionNames = options.conditionNames
            }
            if (options.descriptionFiles) {
              if (
                !Array.isArray(options.descriptionFiles) ||
                options.descriptionFiles.length > 0
              ) {
                throw new Error(
                  'descriptionFiles resolve option is not supported'
                )
              }
              rustOptions.noPackageJson = true
            }
            if (options.extensions) {
              if (!Array.isArray(options.extensions)) {
                throw new Error('extensions resolve option must be an array')
              }
              rustOptions.extensions = options.extensions
            }
            if (options.mainFields) {
              if (!Array.isArray(options.mainFields)) {
                throw new Error('mainFields resolve option must be an array')
              }
              rustOptions.mainFields = options.mainFields
            }
            if (options.exportsFields) {
              if (
                !Array.isArray(options.exportsFields) ||
                options.exportsFields.length > 0
              ) {
                throw new Error('exportsFields resolve option is not supported')
              }
              rustOptions.noExportsField = true
            }
            if (options.mainFiles) {
              if (!Array.isArray(options.mainFiles)) {
                throw new Error('mainFiles resolve option must be an array')
              }
              rustOptions.mainFiles = options.mainFiles
            }
            if (options.modules) {
              if (
                !Array.isArray(options.modules) ||
                options.modules.length > 0
              ) {
                throw new Error('modules resolve option is not supported')
              }
              rustOptions.noModules = true
            }
            if (options.restrictions) {
              // TODO This is ignored for now
            }
            if (options.dependencyType) {
              // TODO This is ignored for now
            }
            if (options.preferRelative) {
              if (typeof options.preferRelative !== 'boolean') {
                throw new Error(
                  'preferRelative resolve option must be a boolean'
                )
              }
              rustOptions.preferRelative = options.preferRelative
            }
            return (
              lookupPath: string,
              request: string,
              callback?: (err?: Error, result?: string) => void
            ) => {
              if (path.isAbsolute(request)) {
                // Relativize absolute requests. Turbopack disallow them in JS code, but here it's
                // generated programatically and there is a smaller problem of
                // non-cacheable/non-portable builds.
                request = path.relative(lookupPath, request)

                // On Windows, the path might be still absolute if it's on a different drive. Just
                // let the resolver throw the error in that case.
                if (
                  !path.isAbsolute(request) &&
                  request.split(path.sep)[0] !== '..'
                ) {
                  request = './' + request
                }
              }

              const promise = ipc
                .sendRequest({
                  type: 'resolve',
                  options: rustOptions,
                  lookupPath,
                  request,
                })
                .then((unknownResult) => {
                  let result = unknownResult as { path: string }
                  if (result && typeof result.path === 'string') {
                    return result.path
                  } else {
                    throw Error(
                      'Expected { path: string } from resolve request'
                    )
                  }
                })
              if (callback) {
                promise
                  .then(
                    (result) => callback(undefined, result),
                    (err) => callback(err)
                  )
                  .catch((err) => {
                    ipc.sendError(err)
                  })
              } else {
                return promise
              }
            }
          },
          emitWarning: makeErrorEmitter('warning', ipc),
          emitError: makeErrorEmitter('error', ipc),
          importModule(
            request: string,
            optionsOrCallback?: any,
            maybeCallback?: (err: Error | null, result?: any) => void
          ) {
            // Support both (request, options, callback) and (request, options) -> Promise
            let callback:
              | ((err: Error | null, result?: any) => void)
              | undefined
            if (typeof optionsOrCallback === 'function') {
              callback = optionsOrCallback
            } else {
              callback = maybeCallback
            }

            const doImport = async () => {
              let actualRequest = request
              // The webpack API allows absolute paths in importModule requests,
              // but Turbopack's resolver expects relative paths. Convert absolute
              // paths to relative ones for backward compatibility with webpack loaders.
              if (path.isAbsolute(request)) {
                actualRequest = path.relative(resourceDir, request)
                if (
                  !path.isAbsolute(actualRequest) &&
                  actualRequest.split(path.sep)[0] !== '..'
                ) {
                  actualRequest = './' + actualRequest
                }
              }

              const result = (await ipc.sendRequest({
                type: 'importModule',
                lookupPath: resourceDir,
                request: actualRequest,
              })) as ImportModuleResult

              return evaluateBundle(result)
            }

            if (!callback) {
              return doImport()
            }
            doImport().then(
              (result) => callback!(null, result),
              (err) => callback!(err as Error)
            )
          },
          getLogger(name: unknown) {
            const logFn = (logType: string, ...args: unknown[]) => {
              let trace: StackFrame[] | undefined
              switch (logType) {
                case LogType.warn:
                case LogType.error:
                case LogType.trace:
                case LogType.debug:
                  trace = parseStackTrace(
                    cutOffLoaderExecution(new Error('Trace').stack!)
                      .split('\n')
                      .slice(3)
                      .join('\n')
                  )
                  break
                default:
                  // TODO: do we need to handle this?
                  break
              }
              // Batch logs messages to be sent at the end
              logs.push({
                time: Date.now(),
                logType,
                args,
                trace,
              })
            }
            let timers: Map<string, [number, number]> | undefined
            let timersAggregates: Map<string, [number, number]> | undefined

            // See https://github.com/webpack/webpack/blob/a48c34b34d2d6c44f9b2b221d7baf278d34ac0be/lib/logging/Logger.js#L8
            return {
              error: logFn.bind(this, LogType.error),
              warn: logFn.bind(this, LogType.warn),
              info: logFn.bind(this, LogType.info),
              log: logFn.bind(this, LogType.log),
              debug: logFn.bind(this, LogType.debug),
              assert: (assertion: boolean, ...args: any[]) => {
                if (!assertion) {
                  logFn(LogType.error, ...args)
                }
              },
              trace: logFn.bind(this, LogType.trace),
              clear: logFn.bind(this, LogType.clear),
              status: logFn.bind(this, LogType.status),
              group: logFn.bind(this, LogType.group),
              groupCollapsed: logFn.bind(this, LogType.groupCollapsed),
              groupEnd: logFn.bind(this, LogType.groupEnd),
              profile: logFn.bind(this, LogType.profile),
              profileEnd: logFn.bind(this, LogType.profileEnd),
              time: (label: string) => {
                timers = timers || new Map()
                timers.set(label, process.hrtime())
              },
              timeLog: (label: string) => {
                const prev = timers && timers.get(label)
                if (!prev) {
                  throw new Error(
                    `No such label '${label}' for WebpackLogger.timeLog()`
                  )
                }
                const time = process.hrtime(prev)
                logFn(LogType.time, [label, ...time])
              },
              timeEnd: (label: string) => {
                const prev = timers && timers.get(label)
                if (!prev) {
                  throw new Error(
                    `No such label '${label}' for WebpackLogger.timeEnd()`
                  )
                }
                const time = process.hrtime(prev)
                /** @type {Map<string | undefined, [number, number]>} */
                timers!.delete(label)
                logFn(LogType.time, [label, ...time])
              },
              timeAggregate: (label: string) => {
                const prev = timers && timers.get(label)
                if (!prev) {
                  throw new Error(
                    `No such label '${label}' for WebpackLogger.timeAggregate()`
                  )
                }
                const time = process.hrtime(prev)
                /** @type {Map<string | undefined, [number, number]>} */
                timers!.delete(label)
                /** @type {Map<string | undefined, [number, number]>} */
                timersAggregates = timersAggregates || new Map()
                const current = timersAggregates.get(label)
                if (current !== undefined) {
                  if (time[1] + current[1] > 1e9) {
                    time[0] += current[0] + 1
                    time[1] = time[1] - 1e9 + current[1]
                  } else {
                    time[0] += current[0]
                    time[1] += current[1]
                  }
                }
                timersAggregates.set(label, time)
              },
              timeAggregateEnd: (label: string) => {
                if (timersAggregates === undefined) return
                const time = timersAggregates.get(label)
                if (time === undefined) return
                timersAggregates.delete(label)
                logFn(LogType.time, [label, ...time])
              },
            }
          },
        }),

        loaders: resolvedLoaders,
        readResource: (
          _filename,
          callback: (
            error: NodeJS.ErrnoException | null,
            data: Buffer,
            sourceMap?: Record<string, unknown> | null
          ) => void
        ) => {
          // TODO assuming that filename === resource, but loaders might change that
          let data =
            typeof content === 'string'
              ? Buffer.from(content, 'utf-8')
              : Buffer.from(content.binary, 'base64')
          callback(null, data, inputSourceMap ?? undefined)
        },
      },
      (err, result) => {
        if (logs.length) {
          ipc.sendInfo({ type: 'log', logs: logs })
          logs.length = 0
        }
        for (const resolved of buildDependencyRequests.values()) {
          if (resolved && nodeRequire.cache[resolved]) {
            buildDependencies.add(resolved)
          }
        }
        const pendingBuildDependencies = [...buildDependencies]
        const loadedBuildFiles = new Set(buildDependencies)
        const buildModuleRequests = new Map<string, [string, string, string]>()
        for (const dependency of pendingBuildDependencies) {
          const loadedModule = nodeRequire.cache[dependency]
          if (!loadedModule) continue
          const edges = moduleChildEdges(loadedModule, dependency)
          for (const manifest of edges.packageManifests) {
            loadedBuildFiles.add(manifest)
          }
          for (const [key, request] of edges.requests) {
            buildModuleRequests.set(key, request)
          }
          for (const child of loadedModule.children ?? []) {
            if (!child.filename) continue
            if (!buildDependencies.has(child.filename)) {
              buildDependencies.add(child.filename)
              loadedBuildFiles.add(child.filename)
              pendingBuildDependencies.push(child.filename)
            }
          }
        }
        // Static tracing covers uncached modules and ESM modules loaded via require(esm)
        // (which sit in require.cache with empty children).
        const buildModuleDependencies = [...buildDependencies].filter(
          (dependency) => {
            const loaded = nodeRequire.cache[dependency]
            return (
              !loaded ||
              dependency.endsWith('.mjs') ||
              types.isModuleNamespaceObject(loaded.exports)
            )
          }
        )
        ipc.sendInfo({
          type: 'dependencies',
          envVariables: getReadEnvVariables(),
          filePaths: [
            ...result.fileDependencies,
            ...result.missingDependencies,
          ],
          directories: result.contextDependencies.map((dep) => [dep, '**']),
          loadedBuildFilePaths: [...loadedBuildFiles].map(contextRelative),
          buildModulePaths: buildModuleDependencies.map(contextRelative),
          loaderResolutions,
          buildDependencyRequests: [...buildDependencyRequests.keys()]
            .map((dependency) => {
              // Webpack identifies directory build dependencies by a trailing slash or backslash.
              // https://github.com/webpack/webpack/blob/f1bdec5cc70236083e45b665831d5d79d6485db7/lib/FileSystemInfo.js#L1741-L1748
              const isDirectory = /[\\/]$/.test(dependency)
              let request = isDirectory ? dependency.slice(0, -1) : dependency
              if (path.isAbsolute(request)) {
                request = path.relative(contextDir, request)
                if (
                  !path.isAbsolute(request) &&
                  request.split(path.sep)[0] !== '..'
                ) {
                  request = `./${request}`
                }
              }
              request =
                path.sep === '/' ? request : request.replaceAll(path.sep, '/')
              return [request, isDirectory] as [string, boolean]
            })
            .sort(([a], [b]) => a.localeCompare(b)),
          // Sorted so identical dependency sets share a task.
          buildModuleRequests: [...buildModuleRequests.keys()]
            .sort()
            .map((key) => buildModuleRequests.get(key)!),
        })
        if (err) {
          // Include resolved loader paths in the error message using
          // the same "(from ...)" style as webpack's format-webpack-messages.
          const loaderPathList = resolvedLoaders.map((loader) => loader.loader)
          const loaderPaths = loaderPathList.join(', ')

          if (!(err instanceof Error)) {
            // String throws lose their stack trace, so we create a
            // synthetic one pointing at the loader.
            const wrappedErr = new Error(
              `${String(err)}\n  (from ${loaderPaths})`
            )
            wrappedErr.stack = `Error: ${String(err)}\n    at loader (${loaderPaths})`
            return reject(wrappedErr)
          }

          // Only append "(from ...)" when no loader path is already
          // visible in the stack trace, to avoid redundant noise.
          const stack = typeof err.stack === 'string' ? err.stack : ''
          if (!loaderPathList.some((p) => stack.includes(p))) {
            err.message += `\n  (from ${loaderPaths})`
          }
          return reject(err)
        }
        if (!result.result) return reject(new Error('No result from loaders'))
        const [source, map] = result.result
        const resolvedValue = {
          assets: [...emittedAssets.values()],
          source: Buffer.isBuffer(source)
            ? { binary: source.toString('base64') }
            : source,
          map:
            typeof map === 'string'
              ? map
              : typeof map === 'object'
                ? JSON.stringify(map)
                : undefined,
        }
        // Delay resolution by one event loop turn to catch deferred errors
        // from loaders (e.g. unhandled Promise rejections, setTimeout throws).
        // During this delay, uncaughtException/unhandledRejection handlers can
        // fire and send the error via IPC before we send the 'end' message.
        setTimeout(() => resolve(resolvedValue), 0)
      }
    )
  })
}

export { transform as default }

function makeErrorEmitter(
  severity: 'warning' | 'error',
  ipc: Ipc<IpcInfoMessage, IpcRequestMessage>
) {
  return function (error: Error | string) {
    ipc.sendInfo({
      type: 'emittedError',
      severity: severity,
      error: structuredError(error),
    })
  }
}
