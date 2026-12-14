import type { NextConfigComplete } from '../../server/config-shared'
import type { __ApiPreviewProps } from '../../server/api-utils'
import type { ProxyMatcher } from '../analysis/get-page-static-info'
import type {
  ExternalObject,
  RefCell,
  NapiTurboEngineOptions,
  NapiSourceDiagnostic,
  NapiProjectOptions,
  NapiPartialProjectOptions,
  NapiCodeFrameOptions,
  NapiCodeFrameLocation,
  TraceServerHandle,
  TraceQueryOptions,
  TraceQueryResult,
  MemoryEvictionMode,
  NapiTurbopackGcOptions,
  LockfileError,
  LockfileResult,
  projectCompilationEventsSubscribe,
  projectFeatureUsage,
  projectInvalidateFileSystemCache,
  projectOnExit,
  projectShutdown,
  projectUpdateInfoSubscribe,
} from './generated-native'

export type { TraceServerHandle, TraceQueryOptions, TraceQueryResult }
export type { LockfileError }

export type { NapiTurboEngineOptions as TurboEngineOptions }

export type { MemoryEvictionMode }

export type { NapiTurbopackGcOptions as TurbopackGcOptions }

export type Lockfile = { __napiType: 'Lockfile' }

export interface TurbopackProjectCallbacks {
  onBeforeDeferredEntries?: () => Promise<void>
}

export interface Binding {
  isWasm: boolean
  turbo: {
    createProject(
      options: ProjectOptions,
      turboEngineOptions: NapiTurboEngineOptions,
      callbacks?: TurbopackProjectCallbacks
    ): Promise<TurbopackResult<Project>>
    startTurbopackTraceServerHandle(
      traceFilePath: string,
      port: number | undefined
    ): TraceServerHandle
    queryTraceSpans(
      handle: TraceServerHandle,
      options: TraceQueryOptions
    ): TraceQueryResult
    databaseCompact(path: string, nextVersion: string): Promise<void>

    nextBuild?: any
  }
  mdx: {
    compile(src: string, options: any): any
    compileSync(src: string, options: any): any
  }
  minify(src: string, options: any): Promise<any>
  minifySync(src: string, options: any): any
  transform(src: string, options: any): Promise<any>
  transformSync(src: string, options: any): any
  parse(src: string, options: any): Promise<string>

  getTargetTriple(): string | undefined
  turbopackCacheVersion(nextVersion: string): string | undefined

  initCustomTraceSubscriber?(traceOutFilePath?: string): ExternalObject<RefCell>
  teardownTraceSubscriber?(guardExternal: ExternalObject<RefCell>): void
  css: {
    lightning: {
      transform(transformOptions: any): any
      transformStyleAttr(transformAttrOptions: any): any
      featureNamesToMask(names: string[]): number
    }
  }

  reactCompiler: {
    isReactCompilerRequired(filename: string): Promise<boolean>
  }

  rspack: {
    getModuleNamedExports(resourcePath: string): Promise<string[]>
    warnForEdgeRuntime(
      source: string,
      isProduction: boolean
    ): Promise<NapiSourceDiagnostic[]>
  }
  expandNextJsTemplate(
    content: Buffer,
    templatePath: string,
    nextPackageDirPath: string,
    replacements: Record<`VAR_${string}`, string>,
    injections: Record<string, string>,
    imports: Record<string, string | null>
  ): string

  lockfileTryAcquire(
    path: string,
    content?: string | null
  ): Promise<LockfileResult>
  lockfileTryAcquireSync(path: string, content?: string | null): LockfileResult
  lockfileUnlock(lockfile: Lockfile): Promise<void>
  lockfileUnlockSync(lockfile: Lockfile): void
  codeFrameColumns(
    source: string,
    location: NapiCodeFrameLocation,
    options?: NapiCodeFrameOptions
  ): string | undefined
}

export type StyledString =
  | {
      type: 'text'
      value: string
    }
  | {
      type: 'code'
      value: string
    }
  | {
      type: 'strong'
      value: string
    }
  | {
      type: 'stack'
      value: StyledString[]
    }
  | {
      type: 'line'
      value: StyledString[]
    }

/** 0-indexed line and column position within a source file. */
export interface SourcePosition {
  line: number
  column: number
}

export interface IssueSource {
  source: {
    ident: string
    filePath: string
  }
  range?: {
    start: SourcePosition
    end: SourcePosition
  }
}

export interface AdditionalIssueSource {
  description: string
  source: IssueSource
  /** Pre-rendered code frame from the Rust NAPI layer */
  codeFrame?: string
}

export interface Issue {
  severity: string
  stage: string
  filePath: string
  title: StyledString
  description?: StyledString
  detail?: StyledString
  source?: IssueSource
  additionalSources?: AdditionalIssueSource[]
  documentationLink: string
  importTraces?: PlainTraceItem[][]
  /** Pre-rendered code frame from the Rust NAPI layer */
  codeFrame?: string
}
export interface PlainTraceItem {
  fsName: string
  path: string
  rootPath: string
  layer?: string
}

export interface BuildFeatureUsage {
  featureName: string
  invocationCount: number
}

export type TurbopackResult<T> = {
  value: T
  issues: Issue[]
}

export interface Middleware {
  endpoint: Endpoint
  isProxy: boolean
  matchers: ProxyMatcher[]
}

export interface Instrumentation {
  nodeJs: Endpoint
  edge: Endpoint
}

/** An App layout. Layouts have route types but no route of their own. */
export interface AuthoredLayout {
  /** The layout's App path, e.g. `/(shop)/cart/layout`. */
  originalName: string
  sourcePath: string
}

export interface AuthoredRouteSlot {
  name: string
  parent: string
}

/** Development facts that routes don't carry. Routes carry their own source files. */
export interface DevelopmentDiscovery {
  layouts: AuthoredLayout[]
  slots: AuthoredRouteSlot[]
  hasTypeScriptFiles: boolean
  hasRootNotFound: boolean
  authoredPagesSpecialRoutes: string[]
}

export interface RawEntrypoints {
  routes: Map<string, Route>
  development?: DevelopmentDiscovery
  middleware?: Middleware
  instrumentation?: Instrumentation
  pagesDocumentEndpoint: Endpoint
  pagesAppEndpoint: Endpoint
  pagesErrorEndpoint: Endpoint
}

interface BaseUpdate {
  resource: {
    headers: unknown
    path: string
  }
  diagnostics: unknown[]
  issues: Issue[]
}

interface IssuesUpdate extends BaseUpdate {
  type: 'issues'
}

interface EcmascriptMergedUpdate {
  type: 'EcmascriptMergedUpdate'
  chunks: { [moduleName: string]: { type: 'partial' } }
  entries: { [moduleName: string]: { code: string; map: string; url: string } }
}

interface PartialUpdate extends BaseUpdate {
  type: 'partial'
  instruction: {
    type: 'ChunkListUpdate'
    merged: EcmascriptMergedUpdate[] | undefined
  }
}

export type Update = IssuesUpdate | PartialUpdate

/**
 * IMPORTANT: This type is duplicated in:
 * turbopack/crates/turbopack-ecmascript-runtime/js/src/nodejs/hmr-types.d.ts
 *
 * The runtime file cannot import from this ES module without triggering module semantics,
 * so we maintain a copy there. Please keep both definitions in sync.
 */
export interface NodeJsEcmascriptMergedUpdate {
  type: 'EcmascriptMergedUpdate'
  entries?: Record<
    string,
    { code: string; url: string; map?: string | undefined }
  >
  chunks?: Record<
    string,
    | { type: 'added' | 'deleted'; modules?: string[] }
    | { type: 'partial'; added?: string[]; deleted?: string[] }
  >
}

export interface NodeJsChunkListUpdate {
  type: 'ChunkListUpdate'
  merged?: NodeJsEcmascriptMergedUpdate[]
  chunks?: Record<string, { type: 'added' | 'deleted' | 'total' | 'partial' }>
}

/** In-process update; unlike wire updates, it has no resource or issues. */
export interface NodeJsPartialHmrUpdate {
  type: 'partial'
  instruction: NodeJsEcmascriptMergedUpdate | NodeJsChunkListUpdate
}

/** Restores the union flattened by napi. */
export type ServerHmrUpdate =
  | { kind: 'none' }
  | { kind: 'restart' }
  | {
      kind: 'partial'
      /** One update per runtime directory, each touching only its chunks. */
      updates: NodeJsEcmascriptMergedUpdate[]
    }

export interface HmrChunkNames {
  /** Relative paths to output chunks that can receive HMR updates (e.g., "server/chunks/ssr/..._.js") */
  chunkNames: string[]
}

/** @see https://github.com/vercel/next.js/blob/415cd74b9a220b6f50da64da68c13043e9b02995/crates/next-napi-bindings/src/next_api/project.rs#L824-L833 */
export interface TurbopackStackFrame {
  isServer: boolean
  isIgnored?: boolean
  file: string
  originalFile?: string
  /** 1-indexed, unlike source map tokens */
  line?: number
  /** 1-indexed, unlike source map tokens */
  column?: number
  methodName?: string
}

export type UpdateMessage =
  | {
      updateType: 'start'
    }
  | {
      updateType: 'end'
      value: UpdateInfo
    }

export type CompilationEvent = {
  typeName: string
  message: string
  severity: string
  eventJson: string
  eventData: any
}

export interface UpdateInfo {
  duration: number
  tasks: number
}

export interface Project {
  update(options: Partial<ProjectOptions>): Promise<void>

  activateLazyChunk(chunkPath: string): Promise<boolean>

  writeAnalyzeData(appDirOnly: boolean): Promise<TurbopackResult<void>>

  getAllCompilationIssues(): Promise<TurbopackResult<void>>

  writeAllEntrypointsToDisk(
    appDirOnly: boolean
  ): Promise<TurbopackResult<Partial<RawEntrypoints>>>

  /**
   * Returns the build-feature-usage telemetry summary — `(featureName,
   * invocationCount)` pairs reported to the Next.js telemetry service.
   *
   * **Must only be called in a `next build` (production) context**, once at the
   * end of the build, after `writeAllEntrypointsToDisk`. The Rust implementation
   * walks the whole-app module graph and will error if invoked from a
   * development project, because dev builds do not produce a complete graph.
   *
   * @see {@link projectFeatureUsage}
   */
  featureUsage(): Promise<BuildFeatureUsage[]>

  entrypointsSubscribe(): AsyncIterableIterator<
    TurbopackResult<RawEntrypoints | {}>
  >

  /**
   * Pulls the update that brings the server runtimes up to date for the route
   * with these entries, and records the route's modules as loaded.
   */
  getServerHmrUpdate(
    entryPaths: string[]
  ): Promise<TurbopackResult<ServerHmrUpdate>>

  /**
   * Forgets what the server runtimes have loaded. Must be called whenever all
   * server modules are re-evaluated. When the runtimes load a route next, pass
   * its entries to record its modules as loaded.
   */
  resetServerHmrState(entryPaths?: string[]): Promise<void>

  clientHmrEvents(
    identifier: string
  ): AsyncIterableIterator<TurbopackResult<Update>>

  clientHmrChunkNamesSubscribe(): AsyncIterableIterator<
    TurbopackResult<HmrChunkNames>
  >

  getSourceForAsset(filePath: string): Promise<string | null>

  getSourceMap(filePath: string): Promise<string | null>

  getSourceMapSync(filePath: string): string | null

  traceSource(
    stackFrame: TurbopackStackFrame,
    currentDirectoryFileUrl: string
  ): Promise<TurbopackStackFrame | null>

  /** @see {@link projectUpdateInfoSubscribe} */
  updateInfoSubscribe(
    aggregationMs: number
  ): AsyncIterableIterator<UpdateMessage>

  /** @see {@link projectCompilationEventsSubscribe} */
  compilationEventsSubscribe(
    eventTypes?: string[]
  ): AsyncIterableIterator<CompilationEvent>

  /** @see {@link projectInvalidateFileSystemCache} */
  invalidateFileSystemCache(): Promise<void>

  /** @see {@link projectShutdown} */
  shutdown(): ReturnType<typeof projectShutdown>

  /** @see {@link projectOnExit} */
  onExit(): ReturnType<typeof projectOnExit>
}

export type Route =
  | {
      type: 'conflict'
    }
  | {
      type: 'app-page'
      appPaths: string[]
      /** Each page file in the route's loader tree, by its entry in `appPaths`. */
      pageFiles: { appPath: string; sourcePath: string }[]
      isInternal: boolean
      pages: {
        originalName: string
        htmlEndpoint: Endpoint
        rscHmrEndpoint: Endpoint
      }[]
    }
  | {
      type: 'app-route' | 'app-route-go'
      originalName: string
      /** The route file, or the metadata file for a metadata route. */
      sourcePath: string
      runtimePage: string
      runtimePathname: string
      staticMetadataSource?: string
      hasActionManifest: boolean
      endpoint: Endpoint
    }
  | {
      type: 'page'
      sourcePath: string
      htmlEndpoint: Endpoint
      dataEndpoint: Endpoint
    }
  | {
      type: 'page-api'
      sourcePath: string
      endpoint: Endpoint
    }

export interface Endpoint {
  /** Write files for the endpoint to disk. */
  writeToDisk(): Promise<TurbopackResult<WrittenEndpoint>>

  /**
   * Listen to client-side changes to the endpoint.
   * After clientChanged() has been awaited it will listen to changes.
   * The async iterator will yield for each change.
   */
  clientChanged(): Promise<AsyncIterableIterator<TurbopackResult<void>>>

  /**
   * Listen to server-side changes to the endpoint.
   * After serverChanged() has been awaited it will listen to changes.
   * The async iterator will yield for each change.
   */
  serverChanged(
    includeIssues: boolean
  ): Promise<AsyncIterableIterator<TurbopackResult<void>>>

  /**
   * Listen to changes to the output of the lazily compiled dynamic import
   * `key`, which serverChanged() and clientChanged() don't include.
   * After lazyChanged() has been awaited it will listen to changes.
   * The async iterator will yield for each change.
   */
  lazyChanged(
    server: boolean,
    key: string
  ): Promise<AsyncIterableIterator<TurbopackResult<void>>>
}

interface EndpointConfig {
  dynamic?: 'auto' | 'force-dynamic' | 'error' | 'force-static'
  dynamicParams?: boolean
  revalidate?: 'never' | 'force-cache' | number
  fetchCache?:
    | 'auto'
    | 'default-cache'
    | 'only-cache'
    | 'force-cache'
    | 'default-no-store'
    | 'only-no-store'
    | 'force-no-store'
  runtime?: 'nodejs' | 'edge'
  preferredRegion?: string
}

export type ServerPath = {
  path: string
  contentHash: string
}

export type WrittenEndpoint =
  | {
      type: 'native'
      /** Absent when native compilation failed before publishing an executable. */
      entryPath?: string
      serverHmrEntryPaths: []
      clientPaths: []
      serverPaths: []
      config: EndpointConfig
    }
  | {
      type: 'nodejs'
      /** The entry path for the endpoint. */
      entryPath: string
      /** Server HMR entry chunk lists owned by this endpoint. */
      serverHmrEntryPaths: string[]
      /** All client paths that have been written for the endpoint. */
      clientPaths: string[]
      /** All server paths that have been written for the endpoint. */
      serverPaths: ServerPath[]
      config: EndpointConfig
    }
  | {
      type: 'edge'
      serverHmrEntryPaths: []
      /** All client paths that have been written for the endpoint. */
      clientPaths: string[]
      /** All server paths that have been written for the endpoint. */
      serverPaths: ServerPath[]
      config: EndpointConfig
    }
  | {
      type: 'none'
      serverHmrEntryPaths: []
      clientPaths: []
      serverPaths: []
      config: EndpointConfig
    }

export interface ProjectOptions extends Omit<
  NapiProjectOptions,
  'nextConfig' | 'additionalRoots' | 'env'
> {
  /**
   * The next.config.js contents.
   */
  nextConfig: NextConfigComplete

  /**
   * A map of environment variables to use when compiling code.
   */
  env: Record<string, string>
}

export interface PartialProjectOptions extends Omit<
  NapiPartialProjectOptions,
  'nextConfig' | 'env'
> {
  /**
   * The next.config.js contents.
   */
  nextConfig?: NextConfigComplete

  /**
   * A map of environment variables to use when compiling code.
   */
  env?: Record<string, string>
}

export interface DefineEnv {
  client: RustifiedOptionalEnv
  edge: RustifiedOptionalEnv
  nodejs: RustifiedOptionalEnv
}

export type RustifiedEnv = { name: string; value: string }[]
export type RustifiedOptionalEnv = { name: string; value: string | undefined }[]

export interface GlobalEntrypoints {
  app: Endpoint | undefined
  document: Endpoint | undefined
  error: Endpoint | undefined
  middleware: Middleware | undefined
  instrumentation: Instrumentation | undefined
}

export type PageRoute =
  | {
      type: 'page'
      htmlEndpoint: Endpoint
      dataEndpoint: Endpoint
    }
  | {
      type: 'page-api'
      endpoint: Endpoint
    }

export type AppRoute =
  | {
      type: 'app-page'
      htmlEndpoint: Endpoint
      rscHmrEndpoint: Endpoint
    }
  | {
      type: 'app-route' | 'app-route-go'
      hasActionManifest: boolean
      endpoint: Endpoint
    }

// pathname -> route
export type PageEntrypoints = Map<string, PageRoute>

// originalName / page -> route
export type AppEntrypoints = Map<string, AppRoute>

export type Entrypoints = {
  global: GlobalEntrypoints
  page: PageEntrypoints
  app: AppEntrypoints
}
