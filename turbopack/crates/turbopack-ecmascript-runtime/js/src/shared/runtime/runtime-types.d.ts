/*
 * This file contains runtime types that are shared between all TurboPack
 * ECMAScript runtimes.
 *
 * It is separate from `runtime-utils.ts` because it can be used outside of
 * runtime code, hence it should not contain any function declarations that are
 * specific to the runtime context.
 */

type CurrentScript = { src: ChunkUrl | null }
type ChunkListPath = string & { readonly brand: unique symbol }
type ChunkListScript = CurrentScript & { readonly brand: unique symbol }
/**
 * The path of a chunk (an internal identifier used by Turbopack for tracking chunk loading), i.e.
 * excluding CHUNK_BASE_PATH and CHUNK_SUFFIX, e.g. `static/chunks/21a106126841c540.js`
 */
type ChunkPath = string & { readonly brand: unique symbol }
type ChunkScript = CurrentScript & { readonly brand: unique symbol }
/**
 * The URL of a chunk (what will be requested from the server), i.e. including CHUNK_BASE_PATH and
 * CHUNK_SUFFIX), e.g. `/_next/static/chunks/21a106126841c540.js?dpl=1123123`
 */
type ChunkUrl = string & { readonly brand: unique symbol }
/**
 * Stores CHUNK_BASE_PATH.
 */
type ChunkBasePath = string & { readonly brand: unique symbol }
/**
 * Stores ASSET_SUFFIX.
 */
type AssetSuffix = string & { readonly brand: unique symbol }
/** The dependency specifier when importing externals */
type DependencySpecifier = string
/** This is a string in development and a number in production (both arbitrary, implementation defined) */
type ModuleId = string | number

interface Exports {
  __esModule?: boolean

  [key: string]: any
}

type ChunkData =
  | ChunkPath
  | {
      path: ChunkPath
      included: ModuleId[]
      excluded: ModuleId[]
      moduleChunks: ChunkPath[]
    }

type GetChunkRelativeURL = (
  chunkPath: ChunkPath | ChunkListPath,
  basePath?: string
) => ChunkUrl

/**
 * The paths of the JS chunks whose module factories are installed in this
 * runtime, in registration order.
 */
type GetLoadedJsChunkPaths = () => ChunkPath[]

type ReexportedObjects = Record<PropertyKey, unknown>[]
type ModuleContextMap = Record<ModuleId, ModuleContextEntry>
type ModuleContextIds = Array<string | ModuleId | undefined | (() => any)>
interface ModuleContextEntry {
  id: () => ModuleId
  module: () => any
}
interface ModuleContext {
  // require call
  (moduleId: string): Exports | EsmNamespaceObject

  // async import call
  import(moduleId: string): Promise<Exports | EsmNamespaceObject>

  keys(): ModuleId[]

  resolve(moduleId: string): ModuleId
}

type CommonJsRequire = (moduleId: ModuleId) => Exports
type RuntimeRequire = (request: string) => Exports
type ModuleContextFactory = (
  ids: ModuleContextIds,
  mode?: number
) => ModuleContext
type EsmImport = (
  moduleId: ModuleId,
  allowExportDefault: boolean
) => EsmNamespaceObject | Promise<EsmNamespaceObject>
type InvokeAsyncLoader = (moduleId: ModuleId) => Promise<Exports>
type ModuleFactoryFunction<
  M extends Module,
  C extends TurbopackBaseContext<M>,
> = {
  bivarianceHack(this: M['exports'], context: C): unknown
}['bivarianceHack']
type EsmExport = (
  bindings: EsmBindings,
  id: ModuleId | undefined,
  dynamic?: boolean
) => void
/**
 * A flat list of `head, ...entries` groups separated by the `0` sentinel. Each head is either a
 * module id, which {@link EsmReexport} instantiates, or the namespace object of an already-imported
 * module, which it uses directly. Each group's entries are either `exportName, importedName` pairs,
 * or a single comma-joined string of those pairs.
 */
type EsmReexports = Array<ModuleId | EsmNamespaceObject | string | 0>
type EsmReexport = (list: EsmReexports, id?: ModuleId) => void
type ExportValue = (value: any, id: ModuleId | undefined) => void
type ExportUrl = (url: string, id: ModuleId | undefined) => void
type ExportNamespace = (namespace: any, id: ModuleId | undefined) => void
type DynamicExport = (
  object: Record<string, any>,
  id: ModuleId | undefined
) => void

type LoadChunk = (chunkPath: ChunkPath) => Promise<any> | undefined
type LoadChunkByUrl = (
  chunkUrl: ChunkUrl,
  resolveOnLoad?: boolean
) => Promise<any> | undefined

/**
 * The runtime's module cache.  Stores the memoized 'Module' object for each instantiated module.
 */
type ModuleCache<M> = Map<ModuleId, M>
// TODO properly type values here
type ModuleFactories = Map<ModuleId, Function>
/**
 * This is an alternating, non-empty array of module factory functions and module ids
 * `[id1, id2..., factory1, id3, factory2, id4, id5, factory3]`
 * There can be multiple ids to support scope hoisted merged modules.
 * The strict mode module factories of a chunk can be prepended as a nested array,
 * which the chunk creates inside a `"use strict"` IIFE.
 */
type CompressedModuleFactories = Array<
  ModuleId | Function | Array<ModuleId | Function>
>

type RelativeURL = (inputUrl: string) => void
type ResolvePathFromModule = (moduleId: string) => string

type AsyncModule = (
  body: (
    handleAsyncDependencies: (
      deps: Dep[]
    ) => Exports[] | Promise<() => Exports[]>,
    asyncResult: (err?: any) => void
  ) => void,
  hasAwait: boolean
) => void

type ResolveAbsolutePath = (modulePath?: string) => string
type ResolveFileUrl = (modulePath: string, root?: string) => string

type ExternalRequire = (
  id: DependencySpecifier,
  thunk: () => any,
  esm?: boolean
) => Exports | EsmNamespaceObject
type ExternalImport = (
  id: DependencySpecifier
) => Promise<Exports | EsmNamespaceObject>

interface Module {
  exports: Function | Exports | Promise<Exports> | AsyncModulePromise
  error: Error | undefined
  id: ModuleId
  namespaceObject?:
    | EsmNamespaceObject
    | Promise<EsmNamespaceObject>
    | AsyncModulePromise<EsmNamespaceObject>
}

interface ModuleWithDirection extends Module {
  children: ModuleId[]
  parents: ModuleId[]
}

type FederationFactory = () => unknown
type FederationInitScope = unknown[]
type FederationShareScope = Record<string, Record<string, FederationProvider>>

interface FederationProvider {
  get: () => FederationFactory | Promise<FederationFactory>
  from: string
  eager: boolean
  loaded?: 0 | 1
}

interface FederationContainer {
  init: (
    scope: FederationShareScope,
    initScope: FederationInitScope
  ) => void | Promise<void>
  get: (
    request: string,
    initScope: FederationInitScope
  ) => FederationFactory | Promise<FederationFactory>
}

interface ModuleFederationRuntimeState {
  shareScopes: Record<string, FederationShareScope>
  initScopes: Record<string, FederationInitScope>
  remoteInitializations: Record<
    string,
    Promise<FederationContainer> | undefined
  >
  toNamespace(value: unknown): unknown
}

interface TurbopackBaseContext<M> {
  a: AsyncModule
  e: Exports
  r: CommonJsRequire
  t: RuntimeRequire
  f: ModuleContextFactory
  i: EsmImport
  A: InvokeAsyncLoader
  s: EsmExport
  S: EsmReexport
  j: DynamicExport
  v: ExportValue
  q: ExportUrl
  n: ExportNamespace
  m: Module
  c: ModuleCache<M>
  M: ModuleFactories
  J: (raw: Exports, namespace: EsmNamespaceObject) => Exports
  B: ModuleFederationRuntimeState
  R: ResolvePathFromModule
  l: LoadChunk
  L: LoadChunkByUrl
  h: GetChunkRelativeURL
  G: GetLoadedJsChunkPaths
  w: string
  P: ResolveAbsolutePath
  F: ResolveFileUrl
  U: RelativeURL
  b: ChunkBasePath
  X: AssetSuffix
  x: ExternalRequire
  y: ExternalImport
  z: CommonJsRequire
  g: typeof globalThis
}
