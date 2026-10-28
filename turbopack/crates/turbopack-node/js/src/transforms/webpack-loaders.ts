import type { Channel as Ipc } from '../types'
import { dirname, resolve as pathResolve } from 'path'
import {
  StackFrame,
  parse as parseStackTrace,
} from '../compiled/stacktrace-parser'
import { structuredError } from '../error'
import {
  getReadEnvVariables,
  type BuildModuleRequest,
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
import Module, { createRequire } from 'module'

export type { IpcInfoMessage, IpcRequestMessage } from './transforms'

// CommonJS requests Node resolved, keyed by lookup directory and then resolved filename. Cached
// modules only expose their children's filenames, and a request reconstructed from a symlinked
// package's real path loses the package name, so a nearer package would not invalidate it. Node
// skips resolution for repeated requests from the same directory, so requests are keyed by it.
const resolvedRequests = new Map<string, Map<string, Set<string>>>()
const moduleWithResolveFilename = Module as typeof Module & {
  _resolveFilename(
    request: string,
    parent: NodeJS.Module | undefined,
    isMain: boolean,
    options?: { paths?: string[] }
  ): string
}
const originalResolveFilename = moduleWithResolveFilename._resolveFilename
moduleWithResolveFilename._resolveFilename = function (
  request,
  parent,
  isMain,
  options
) {
  const resolved = originalResolveFilename.call(
    this,
    request,
    parent,
    isMain,
    options
  )
  // Requests resolved with custom lookup paths cannot be reproduced from the parent's directory.
  if (parent?.filename && !options?.paths && path.isAbsolute(resolved)) {
    const lookupPath = path.dirname(parent.filename)
    let requestsByFilename = resolvedRequests.get(lookupPath)
    if (!requestsByFilename) {
      requestsByFilename = new Map()
      resolvedRequests.set(lookupPath, requestsByFilename)
    }
    let requests = requestsByFilename.get(resolved)
    if (!requests) {
      requests = new Set()
      requestsByFilename.set(resolved, requests)
    }
    requests.add(request)
  }
  return resolved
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

const transform = async (
  ipc: TransformIpc,
  content: string | { binary: string },
  name: string,
  query: string,
  loaders: LoaderConfig[],
  target: string,
  mode: 'development' | 'production',
  sourceMap: boolean,
  inputSourceMap: Record<string, unknown> | null
) => {
  const resource = pathResolve(contextDir, name)
  const resourceDir = dirname(resource)
  const resolvedLoaders = await Promise.all(
    loaders.map(async (config) => {
      const { loader, options } =
        typeof config === 'string' ? { loader: config, options: {} } : config
      const result = (await ipc.sendRequest({
        type: 'resolveLoader',
        lookupPaths: [contextDir, resourceDir],
        request: loader,
      })) as { path: string }
      return { loader: result.path, options }
    })
  )
  return new Promise((resolve, reject) => {
    const nodeRequire = createRequire(path.join(contextDir, 'package.json'))
    const buildDependencies = new Set(
      resolvedLoaders.map((loader) => loader.loader)
    )
    const buildModuleRequests = new Map<string, BuildModuleRequest>()
    const buildDependencyRequests = new Set<string>()
    const addBuildModuleRequest = (
      dependency: string,
      lookupPath: string,
      expectedPath: string,
      bypassExports = false
    ) => {
      let request = dependency
      if (path.isAbsolute(request)) {
        request = path.relative(lookupPath, request)
        if (!path.isAbsolute(request) && request.split(path.sep)[0] !== '..') {
          request = `./${request}`
        }
      }
      request = request.replaceAll(path.sep, '/')
      buildModuleRequests.set(`${lookupPath}\0${request}\0${bypassExports}`, {
        lookupPath,
        request,
        expectedPath,
        bypassExports,
      })
    }
    const addBuildDependency = (dependency: string) => {
      buildDependencyRequests.add(dependency)
      if (!/[\\/]$/.test(dependency)) {
        try {
          // Node resolution is only used to inspect the runtime cache. Rust tracks the request,
          // classifies filesystem inputs, and reports unresolved dependencies.
          const resolved = nodeRequire.resolve(dependency)
          buildDependencies.add(resolved)
        } catch {}
      }
    }

    const logs: Array<{
      time: number
      logType: string
      args: unknown[]
      trace: StackFrame[] | undefined
    }> = []

    let loaderContext: any
    runLoaders(
      {
        resource: resource + query,
        context: (loaderContext = {
          version: 2,
          _module: {
            // For debugging purpose, if someone find context is not full compatible to
            // webpack they can guess this comes from turbopack
            __reserved: 'TurbopackContext',
          },
          currentTraceSpan: new DummySpan(),
          rootContext: contextDir,
          target,
          mode,
          sourceMap,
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
        const pendingBuildDependencies = [...buildDependencies]
        for (const dependency of pendingBuildDependencies) {
          const loadedModule = nodeRequire.cache[dependency]
          if (!loadedModule) continue
          for (const child of loadedModule.children) {
            if (!buildDependencies.has(child.filename)) {
              buildDependencies.add(child.filename)
              pendingBuildDependencies.push(child.filename)
            }
            const lookupPath = path.dirname(dependency)
            const requests = resolvedRequests
              .get(lookupPath)
              ?.get(child.filename)
            if (requests) {
              for (const request of requests) {
                addBuildModuleRequest(request, lookupPath, child.filename)
              }
              continue
            }
            // Modules resolved before the hook was installed, or with custom lookup paths, fall
            // back to webpack's cached-child reconstruction, which bypasses exports for package
            // subpaths that Node has already loaded.
            // https://github.com/webpack/webpack/blob/f1bdec5cc70236083e45b665831d5d79d6485db7/lib/FileSystemInfo.js#L1835-L1895
            const modulePath = loadedModule.paths.find((modulePath) =>
              child.filename.startsWith(`${modulePath}${path.sep}`)
            )
            let request = modulePath
              ? child.filename.slice(modulePath.length + 1)
              : path.relative(lookupPath, child.filename)
            if (request.endsWith('.js')) request = request.slice(0, -3)
            request = request.replaceAll(path.sep, '/')
            if (
              !modulePath &&
              !request.startsWith('../') &&
              !path.isAbsolute(request)
            ) {
              request = `./${request}`
            }
            addBuildModuleRequest(
              request,
              lookupPath,
              child.filename,
              !!modulePath
            )
          }
        }
        const buildModuleDependencies = [...buildDependencies].filter(
          (dependency) => !nodeRequire.cache[dependency]
        )
        ipc.sendInfo({
          type: 'dependencies',
          envVariables: getReadEnvVariables(),
          filePaths: [
            ...result.fileDependencies,
            ...result.missingDependencies,
          ],
          directories: result.contextDependencies.map((dep) => [dep, '**']),
          buildFilePaths: [...buildDependencies],
          buildModulePaths: buildModuleDependencies,
          buildDependencyRequests: [...buildDependencyRequests]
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
          buildModuleRequests: [...buildModuleRequests.values()],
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
