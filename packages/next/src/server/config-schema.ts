import type { NextConfig } from './config'
import { VALID_LOADERS } from '../shared/lib/image-config'

import { z } from 'next/dist/compiled/zod'
import type zod from 'next/dist/compiled/zod'

import type { SizeLimit } from '../types'
import {
  LIGHTNINGCSS_FEATURE_NAMES,
  type ExportPathMap,
  type TurbopackLoaderItem,
  type TurbopackOptions,
  type TurbopackModuleFederationOptions,
  type TurbopackRuleConfigItem,
  type TurbopackRuleConfigCollection,
  type TurbopackRuleCondition,
  type TurbopackLoaderBuiltinCondition,
} from './config-shared'
import type {
  Header,
  Rewrite,
  RouteHas,
  Redirect,
} from '../lib/load-custom-routes'
import { SUPPORTED_TEST_RUNNERS_LIST } from '../shared/lib/constants'

// A custom zod schema for the SizeLimit type
const zSizeLimit = z.custom<SizeLimit>((val) => {
  if (typeof val === 'number' || typeof val === 'string') {
    return true
  }
  return false
})

const zExportMap: zod.ZodType<ExportPathMap> = z.record(
  z.string(),
  z.object({
    page: z.string(),
    query: z.any(), // NextParsedUrlQuery

    // private optional properties
    _fallbackRouteParams: z.array(z.any()).optional(),
    _notFoundParams: z.array(z.string()).optional(),
    _isAppDir: z.boolean().optional(),
    _isDynamicError: z.boolean().optional(),
    _isRoutePPREnabled: z.boolean().optional(),
    _allowEmptyStaticShell: z.boolean().optional(),
    _isFallbackUpgradeable: z.boolean().optional(),
  })
)

const zRouteHas: zod.ZodType<RouteHas> = z.union([
  z.object({
    type: z.enum(['header', 'query', 'cookie']),
    key: z.string(),
    value: z.string().optional(),
  }),
  z.object({
    type: z.literal('host'),
    key: z.undefined().optional(),
    value: z.string(),
  }),
])

const zRewrite: zod.ZodType<Rewrite> = z.object({
  source: z.string(),
  destination: z.string(),
  basePath: z.literal(false).optional(),
  locale: z.literal(false).optional(),
  has: z.array(zRouteHas).optional(),
  missing: z.array(zRouteHas).optional(),
  internal: z.boolean().optional(),
})

const zRedirect: zod.ZodType<Redirect> = z
  .object({
    source: z.string(),
    destination: z.string(),
    basePath: z.literal(false).optional(),
    locale: z.literal(false).optional(),
    has: z.array(zRouteHas).optional(),
    missing: z.array(zRouteHas).optional(),
    internal: z.boolean().optional(),
  })
  .and(
    z.union([
      z.object({
        statusCode: z.never().optional(),
        permanent: z.boolean(),
      }),
      z.object({
        statusCode: z.number(),
        permanent: z.never().optional(),
      }),
    ])
  )

const zHeader: zod.ZodType<Header> = z.object({
  source: z.string(),
  basePath: z.literal(false).optional(),
  locale: z.literal(false).optional(),
  headers: z.array(z.object({ key: z.string(), value: z.string() })),
  has: z.array(zRouteHas).optional(),
  missing: z.array(zRouteHas).optional(),

  internal: z.boolean().optional(),
})

const zTurbopackLoaderItem: zod.ZodType<TurbopackLoaderItem> = z.union([
  z.string(),
  z.strictObject({
    loader: z.string(),
    // Any JSON value can be used as turbo loader options, so use z.any() here
    options: z.record(z.string(), z.any()).optional(),
  }),
])

const zTurbopackLoaderBuiltinCondition: zod.ZodType<TurbopackLoaderBuiltinCondition> =
  z.union([
    z.literal('browser'),
    z.literal('foreign'),
    z.literal('development'),
    z.literal('production'),
    z.literal('node'),
    z.literal('edge-light'),
  ])

const zTurbopackCondition: zod.ZodType<TurbopackRuleCondition> = z.union([
  z.strictObject({ all: z.lazy(() => z.array(zTurbopackCondition)) }),
  z.strictObject({ any: z.lazy(() => z.array(zTurbopackCondition)) }),
  z.strictObject({ not: z.lazy(() => zTurbopackCondition) }),
  zTurbopackLoaderBuiltinCondition,
  z.strictObject({
    path: z.union([z.string(), z.instanceof(RegExp)]).optional(),
    content: z.instanceof(RegExp).optional(),
    query: z.union([z.string(), z.instanceof(RegExp)]).optional(),
    contentType: z.union([z.string(), z.instanceof(RegExp)]).optional(),
  }),
])

const zTurbopackModuleType = z.enum([
  'asset',
  'ecmascript',
  'typescript',
  'css',
  'css-module',
  'json',
  'wasm',
  'raw',
  'node',
  'bytes',
  'text',
])

const zTurbopackRuleConfigItem: zod.ZodType<TurbopackRuleConfigItem> =
  z.strictObject({
    loaders: z.array(zTurbopackLoaderItem).optional(),
    as: z.string().optional(),
    condition: zTurbopackCondition.optional(),
    type: zTurbopackModuleType.optional(),
  })

const zTurbopackRuleConfigCollection: zod.ZodType<TurbopackRuleConfigCollection> =
  z.union([
    zTurbopackRuleConfigItem,
    z.array(z.union([zTurbopackLoaderItem, zTurbopackRuleConfigItem])),
  ])

function isJSONSerializable(value: unknown, seen = new Set<object>()): boolean {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    return true
  }
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value !== 'object' || seen.has(value)) return false
  seen.add(value)
  const valid = Array.isArray(value)
    ? value.every((item) => isJSONSerializable(item, seen))
    : Object.getPrototypeOf(value) === Object.prototype &&
      Object.values(value).every((item) => isJSONSerializable(item, seen))
  seen.delete(value)
  return valid
}

const isBareFederationManifest = (value: string) => /^https?:/i.test(value)

const zTurbopackModuleFederationScript = z.string().refine((external) => {
  const separator = external.indexOf('@')
  return (
    !isBareFederationManifest(external) &&
    separator > 0 &&
    separator < external.length - 1
  )
}, 'Module Federation script remotes must use "globalName@url"')

const zTurbopackModuleFederationScriptList = z
  .array(zTurbopackModuleFederationScript)
  .min(1)

const zTurbopackModuleFederationManifestUrl = z.string().refine((value) => {
  try {
    const url = new URL(value)
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      !url.username &&
      !url.password &&
      url.pathname.endsWith('.json')
    )
  } catch {
    return false
  }
}, 'Manifest must be an http(s) URL whose pathname ends in .json, without credentials')

// Discriminate before validating so a malformed script doesn't acquire a
// manifest diagnostic (or a URL with userinfo get parsed as a script).
const zTurbopackModuleFederationBareRemote = z
  .string()
  .superRefine((value, context) => {
    const schema = isBareFederationManifest(value)
      ? zTurbopackModuleFederationManifestUrl
      : zTurbopackModuleFederationScript
    const result = schema.safeParse(value)
    if (!result.success) {
      for (const issue of result.error.issues) {
        context.addIssue(issue)
      }
    }
  })

const zTurbopackModuleFederationRemoteConfig = z.union([
  zTurbopackModuleFederationBareRemote,
  zTurbopackModuleFederationScriptList,
  z.strictObject({
    external: z.union([
      zTurbopackModuleFederationScript,
      zTurbopackModuleFederationScriptList,
    ]),
    shareScope: z.string().optional(),
  }),
  z.strictObject({
    manifest: zTurbopackModuleFederationManifestUrl,
    shareScope: z.string().optional(),
  }),
])

const zTurbopackModuleFederationSharedConfig = z.union([
  z.string(),
  z.strictObject({
    eager: z.boolean().optional(),
    import: z.union([z.string(), z.literal(false)]).optional(),
    packageName: z.string().optional(),
    requiredVersion: z.union([z.string(), z.literal(false)]).optional(),
    shareKey: z.string().optional(),
    shareScope: z.string().optional(),
    singleton: z.boolean().optional(),
    strictVersion: z.boolean().optional(),
    version: z.union([z.string(), z.literal(false)]).optional(),
  }),
])

const zTurbopackModuleFederationExposeConfig = z.union([
  z.string(),
  z.array(z.string()),
  z.strictObject({
    import: z.union([z.string(), z.array(z.string())]),
    name: z.string().optional(),
  }),
])

const zTurbopackModuleFederationFilename = z
  .string()
  .refine(
    (filename) =>
      filename.length > 0 &&
      !filename.startsWith('/') &&
      !filename.startsWith('\\') &&
      !filename.includes('?') &&
      !filename.includes('#') &&
      !filename.includes('://') &&
      !filename.split(/[\\/]/).some((segment) => !segment || segment === '..'),
    'Module Federation filename must be a safe relative path without empty or ".." segments'
  )

const zTurbopackModuleFederationTsConfigPath = z
  .string()
  .refine(
    (value) =>
      value.length > 0 &&
      !value.startsWith('/') &&
      !value.startsWith('\\') &&
      !/[\\:\0?#]/.test(value) &&
      value.split('/').every((segment) => segment !== '' && segment !== '..') &&
      value.split('/').at(-1) !== '.',
    'Module Federation dts.generateTypes.tsConfigPath must be a safe relative project path'
  )

const zTurbopackModuleFederationDts = z.union([
  z.literal(false),
  z.strictObject({
    generateTypes: z.union([
      z.literal(true),
      z.strictObject({
        tsConfigPath: zTurbopackModuleFederationTsConfigPath.optional(),
        abortOnError: z.boolean().optional(),
        extractThirdParty: z.boolean().optional(),
        extractRemoteTypes: z.boolean().optional(),
      }),
    ]),
  }),
])

const zTurbopackModuleFederationConfig: zod.ZodType<TurbopackModuleFederationOptions> =
  z
    .strictObject({
      name: z.string().min(1).optional(),
      filename: zTurbopackModuleFederationFilename.optional(),
      remotes: z
        .union([
          z.record(z.string().min(1), zTurbopackModuleFederationRemoteConfig),
          z.array(
            z.union([
              zTurbopackModuleFederationScript,
              z.record(
                z.string().min(1),
                zTurbopackModuleFederationRemoteConfig
              ),
            ])
          ),
        ])
        .optional(),
      exposes: z
        .union([
          z.record(z.string(), zTurbopackModuleFederationExposeConfig),
          z.array(
            z.union([
              z.string(),
              z.record(z.string(), zTurbopackModuleFederationExposeConfig),
            ])
          ),
        ])
        .optional(),
      shared: z
        .union([
          z.record(z.string(), zTurbopackModuleFederationSharedConfig),
          z.array(
            z.union([
              z.string(),
              z.record(z.string(), zTurbopackModuleFederationSharedConfig),
            ])
          ),
        ])
        .optional(),
      shareScope: z.string().optional(),
      remoteType: z.literal('script').optional(),
      shareStrategy: z.enum(['version-first', 'loaded-first']).optional(),
      implementation: z.string().min(1).optional(),
      dts: zTurbopackModuleFederationDts.optional(),
      runtimePlugins: z
        .array(
          z.union([
            z.string().min(1),
            z.tuple([
              z.string().min(1),
              z.unknown().refine(isJSONSerializable),
            ]),
          ])
        )
        .optional(),
    })
    .superRefine((config, context) => {
      const { remotes, shareScope = 'default' } = config
      if (Array.isArray(remotes)) {
        const aliases = new Map<string, { scope: string; manifest: boolean }>()
        remotes.forEach((item, index) => {
          const entries =
            typeof item === 'string'
              ? ([[item.split('@', 1)[0], item]] as const)
              : Object.entries(item)
          for (const [alias, remote] of entries) {
            const scope =
              typeof remote === 'object' && !Array.isArray(remote)
                ? (remote.shareScope ?? shareScope)
                : shareScope
            const manifest =
              typeof remote === 'string'
                ? isBareFederationManifest(remote)
                : !Array.isArray(remote) && 'manifest' in remote
            const previous = aliases.get(alias)
            if (previous?.manifest || (previous && manifest)) {
              context.addIssue({
                code: 'custom',
                path: ['remotes', index],
                message: `Module Federation remote '${alias}' cannot repeat a manifest alias`,
              })
            } else if (previous && previous.scope !== scope) {
              context.addIssue({
                code: 'custom',
                path: ['remotes', index],
                message: `Module Federation remote '${alias}' uses conflicting share scopes`,
              })
            } else {
              aliases.set(alias, { scope, manifest })
            }
          }
        })
      }
      if (
        config.dts &&
        (!config.exposes || Object.keys(config.exposes).length === 0)
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['dts'],
          message:
            'Module Federation dts.generateTypes requires exposed modules',
        })
      }
      if (config.exposes && !config.name) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['name'],
          message:
            'Module Federation exposes require a non-empty container name',
        })
      }
    })

const zTurbopackConfig: zod.ZodType<TurbopackOptions> = z.strictObject({
  rules: z.record(z.string(), zTurbopackRuleConfigCollection).optional(),
  resolveAlias: z
    .record(
      z.string(),
      z.union([
        z.literal(false),
        z.string(),
        z.array(z.string()),
        z.record(
          z.string(),
          z.union([z.literal(false), z.string(), z.array(z.string())])
        ),
      ])
    )
    .optional(),
  resolveExtensions: z.array(z.string()).optional(),
  root: z.string().optional(),
  debugIds: z.boolean().optional(),
  chunkLoadingGlobal: z.string().optional(),
  ignoreIssue: z
    .array(
      z.object({
        path: z.union([z.string(), z.instanceof(RegExp)]),
        title: z.union([z.string(), z.instanceof(RegExp)]).optional(),
        description: z.union([z.string(), z.instanceof(RegExp)]).optional(),
      })
    )
    .optional(),
})

export const experimentalSchema = {
  agentUpgrade: z
    .union([
      z.enum(['security', 'latest', 'experimental-future']),
      z.literal(false),
    ])
    .optional(),
  agentFeedback: z.boolean().optional(),
  turbopackAdditionalRoots: z
    .record(
      z.string(),
      z.strictObject({
        path: z.string(),
        ignoreIfMissing: z.boolean().optional(),
      })
    )
    .optional(),
  turbopackDetectGlobalVirtualStore: z.boolean().optional(),
  outputHashSalt: z.string().optional(),
  useSkewCookie: z.boolean().optional(),
  after: z.boolean().optional(),
  appNavFailHandling: z.boolean().optional(),
  parallelRouteMetadata: z.boolean().optional(),
  coldCacheBadge: z.boolean().optional(),
  preloadEntriesOnStart: z.boolean().optional(),
  allowedRevalidateHeaderKeys: z.array(z.string()).optional(),
  staleTimes: z
    .object({
      dynamic: z.number().optional(),
      static: z.number().gte(30).optional(),
    })
    .optional(),
  cacheLife: z
    .record(
      z.object({
        stale: z.number().optional(),
        revalidate: z.number().optional(),
        expire: z.number().optional(),
      })
    )
    .optional(),
  cacheHandlers: z.record(z.string(), z.string().optional()).optional(),
  clientRouterFilter: z.boolean().optional(),
  clientRouterFilterRedirects: z.boolean().optional(),
  clientRouterFilterAllowedRate: z.number().optional(),
  cpus: z.number().optional(),
  memoryBasedWorkersCount: z.boolean().optional(),
  craCompat: z.boolean().optional(),
  caseSensitiveRoutes: z.boolean().optional(),
  clientParamParsingOrigins: z.array(z.string()).optional(),
  dynamicOnHover: z.boolean().optional(),
  reactBrowserBailout: z.boolean().optional(),
  useOffline: z.boolean().optional(),
  optimisticRouting: z.boolean().optional(),
  concurrentRouterQueue: z.boolean().optional(),
  instrumentationClientRouterTransitionEvents: z.boolean().optional(),
  varyParams: z.boolean().optional(),
  prefetchInlining: z
    .union([
      z.boolean(),
      z.object({
        maxSize: z.number().optional(),
        maxBundleSize: z.number().optional(),
      }),
    ])
    .optional(),
  devMemoryThresholdRestart: z.boolean().optional(),
  disableOptimizedLoading: z.boolean().optional(),
  disablePostcssPresetEnv: z.boolean().optional(),
  cacheComponents: z.boolean().optional(),
  inlineCss: z.boolean().optional(),
  esmExternals: z.union([z.boolean(), z.literal('loose')]).optional(),
  serverActions: z
    .object({
      bodySizeLimit: zSizeLimit.optional(),
      allowedOrigins: z.array(z.string()).optional(),
    })
    .optional(),
  maxPostponedStateSize: zSizeLimit.optional(),
  disableResumeDataCacheCompression: z.boolean().optional(),
  // The original type was Record<string, any>
  extensionAlias: z.record(z.string(), z.any()).optional(),
  externalDir: z.boolean().optional(),
  externalMiddlewareRewritesResolve: z.boolean().optional(),
  externalProxyRewritesResolve: z.boolean().optional(),
  exposeTestingApiInProductionBuild: z.boolean().optional(),
  requestInsights: z.boolean().optional(),
  fallbackNodePolyfills: z.literal(false).optional(),
  fetchCacheKeyPrefix: z.string().optional(),
  forceSwcTransforms: z.boolean().optional(),
  fullySpecified: z.boolean().optional(),
  gzipSize: z.boolean().optional(),
  imgOptConcurrency: z.number().int().optional().nullable(),
  imgOptOperationCache: z.boolean().optional().nullable(),
  imgOptTimeoutInSeconds: z.number().int().optional(),
  imgOptMaxInputPixels: z.number().int().optional(),
  imgOptSequentialRead: z.boolean().optional().nullable(),
  imgOptMozjpeg: z.boolean().optional(),
  imgOptSafeMode: z
    .union([
      z.boolean(),
      z.strictObject({
        nextImage: z.boolean().optional(),
      }),
    ])
    .optional(),
  isrFlushToDisk: z.boolean().optional(),
  largePageDataBytes: z.number().optional(),
  linkNoTouchStart: z.boolean().optional(),
  manualClientBasePath: z.boolean().optional(),
  middlewarePrefetch: z.enum(['strict', 'flexible']).optional(),
  proxyPrefetch: z.enum(['strict', 'flexible']).optional(),
  middlewareClientMaxBodySize: zSizeLimit.optional(),
  proxyClientMaxBodySize: zSizeLimit.optional(),
  multiZoneDraftMode: z.boolean().optional(),
  cssChunking: z
    .union([
      z.boolean(),
      z.literal('strict'),
      z.literal('loose'),
      z.literal('graph'),
      z.strictObject({ type: z.literal('strict') }),
      z.strictObject({ type: z.literal('loose') }),
      z.strictObject({
        type: z.literal('graph'),
        requestCost: z.number().nonnegative().finite().optional(),
        weightDistribution: z.number().nonnegative().finite().optional(),
      }),
    ])
    .optional(),
  nextScriptWorkers: z.boolean().optional(),
  // The critter option is unknown, use z.any() here
  optimizeCss: z.union([z.boolean(), z.any()]).optional(),
  optimisticClientCache: z.boolean().optional(),
  parallelServerCompiles: z.boolean().optional(),
  parallelServerBuildTraces: z.boolean().optional(),
  ppr: z
    .union([z.boolean(), z.literal('incremental')])
    .readonly()
    .optional(),
  taint: z.boolean().optional(),
  blockingSSR: z.boolean().optional(),
  externalBrowserRuntime: z.boolean().optional(),
  prerenderEarlyExit: z.boolean().optional(),
  proxyTimeout: z.number().gte(0).optional(),
  rootParams: z.boolean().optional(),
  mcpServer: z.boolean().optional(),
  exposeRuntimeErrorsToHMR: z.boolean().optional(),
  removeUncaughtErrorAndRejectionListeners: z.boolean().optional(),
  validateRSCRequestHeaders: z.boolean().optional(),
  scrollRestoration: z.boolean().optional(),
  sri: z
    .object({
      algorithm: z.enum(['sha256', 'sha384', 'sha512']).optional(),
    })
    .optional(),
  swcPlugins: z
    // The specific swc plugin's option is unknown, use z.any() here
    .array(z.tuple([z.string(), z.record(z.string(), z.any())]))
    .optional(),
  swcEnvOptions: z
    .object({
      mode: z.enum(['usage', 'entry']).optional(),
      coreJs: z.string().optional(),
      skip: z.array(z.string()).optional(),
      include: z.array(z.string()).optional(),
      exclude: z.array(z.string()).optional(),
      shippedProposals: z.boolean().optional(),
      forceAllTransforms: z.boolean().optional(),
      debug: z.boolean().optional(),
      loose: z.boolean().optional(),
    })
    .optional(),
  swcTraceProfiling: z.boolean().optional(),
  // NonNullable<webpack.Configuration['experiments']>['buildHttp']
  urlImports: z.any().optional(),
  workerThreads: z.boolean().optional(),
  webVitalsAttribution: z
    .array(
      z.union([
        z.literal('CLS'),
        z.literal('FCP'),
        z.literal('INP'),
        z.literal('LCP'),
        z.literal('TTFB'),
      ])
    )
    .optional(),
  // This is partial set of mdx-rs transform options we support, aligned
  // with next_core::next_config::MdxRsOptions. Ensure both types are kept in sync.
  mdxRs: z
    .union([
      z.boolean(),
      z.object({
        development: z.boolean().optional(),
        jsxRuntime: z.string().optional(),
        jsxImportSource: z.string().optional(),
        providerImportSource: z.string().optional(),
        mdxType: z.enum(['gfm', 'commonmark']).optional(),
      }),
    ])
    .optional(),
  transitionIndicator: z.boolean().optional(),
  gestureTransition: z.boolean().optional(),
  hydrationChangeEvent: z.boolean().optional(),
  prepareNavigation: z.boolean().optional(),
  typedRoutes: z.boolean().optional(),
  webpackBuildWorker: z.boolean().optional(),
  webpackMemoryOptimizations: z.boolean().optional(),
  turbopackMemoryEviction: z
    .union([z.literal(false), z.literal('full'), z.literal('auto')])
    .optional(),
  turbopackGc: z
    .union([
      z.boolean(),
      z.strictObject({
        minProgressMs: z.number().min(0).finite().optional(),
        rootTtlMs: z.number().min(0).finite().optional(),
      }),
    ])
    .optional(),
  turbopackPluginRuntimeStrategy: z
    .enum(['auto', 'workerThreads', 'childProcesses'])
    .optional(),
  turbopackMinify: z
    .union([
      z.boolean(),
      z.strictObject({
        server: z.boolean().optional(),
        client: z.boolean().optional(),
        edge: z.boolean().optional(),
      }),
    ])
    .optional(),
  goRoutes: z.boolean().optional(),
  turbopackFileSystemCacheForDev: z.boolean().optional(),
  turbopackFileSystemCacheForBuild: z.boolean().optional(),
  turbopackSeedCacheFromWorktree: z.boolean().optional(),
  turbopackStaleOutputMaxAge: z.number().min(0).finite().optional(),
  turbopackSourceMaps: z.boolean().optional(),
  turbopackInputSourceMaps: z.boolean().optional(),
  turbopackFileTracingForDev: z.boolean().optional(),
  turbopackModuleFragments: z.boolean().optional(),
  turbopackRemoveUnusedImports: z.boolean().optional(),
  turbopackRemoveUnusedExports: z.boolean().optional(),
  turbopackScopeHoisting: z.boolean().optional(),
  turbopackSharedRuntime: z.boolean().optional(),
  turbopackModuleFederation: zTurbopackModuleFederationConfig.optional(),
  turbopackChunking: z
    .object({
      clusters: z.array(z.array(z.instanceof(RegExp))).optional(),
      firstPageLoadPriority: z.number().min(0).max(1).optional(),
      priorityRoutes: z.array(z.instanceof(RegExp)).optional(),
      priorityBoost: z.number().min(1).optional(),
      requestCost: z.number().min(0).finite().optional(),
      minChunkSize: z.number().min(0).optional(),
      maxChunkCountPerGroup: z.number().min(0).optional(),
      maxMergeChunkSize: z.number().min(0).optional(),
      maxChunkSize: z.number().min(0).optional(),
      maxServerChunkSize: z.number().min(0).optional(),
      minComponentChunkSize: z.number().min(0).optional(),
      generateComponentChunks: z.boolean().optional(),
      minServerChunkSize: z.number().min(0).optional(),
      maxMergeServerChunkSize: z.number().min(0).optional(),
    })
    .optional(),
  turbopackWorkerAssetPrefix: z.string().optional(),
  turbopackClientSideNestedAsyncChunking: z.boolean().optional(),
  turbopackServerSideNestedAsyncChunking: z.boolean().optional(),
  turbopackLazyDynamicImports: z.boolean().optional(),
  turbopackLazyDynamicImportsSSR: z.boolean().optional(),
  turbopackImportTypeBytes: z.boolean().optional(),
  turbopackUseBuiltinBabel: z.boolean().optional(),
  turbopackUseBuiltinSass: z.boolean().optional(),
  turbopackLocalPostcssConfig: z.boolean().optional(),
  turbopackModuleIds: z.enum(['named', 'deterministic']).optional(),
  turbopackInferModuleSideEffects: z.boolean().optional(),
  turbopackCjsTreeShaking: z.boolean().optional(),
  turbopackMangleExportNames: z.boolean().optional(),
  turbopackMangleViaMaterializedNamespaceObject: z.boolean().optional(),
  turbopackCjsScopeHoisting: z.boolean().optional(),
  turbopackCrossModuleConstants: z.boolean().optional(),
  turbopackServerFastRefresh: z.boolean().optional(),
  optimizePackageImports: z.array(z.string()).optional(),
  optimizeServerReact: z.boolean().optional(),
  strictRouteTypes: z.boolean().optional(),
  useTypeScriptCli: z.boolean().optional(),
  clientTraceMetadata: z.array(z.string()).optional(),
  serverMinification: z.boolean().optional(),
  serverSourceMaps: z.boolean().optional(),
  useWasmBinary: z.boolean().optional(),
  useLightningcss: z.boolean().optional(),
  lightningCssFeatures: z
    .object({
      include: z.array(z.enum(LIGHTNINGCSS_FEATURE_NAMES)).optional(),
      exclude: z.array(z.enum(LIGHTNINGCSS_FEATURE_NAMES)).optional(),
    })
    .optional(),
  testProxy: z.boolean().optional(),
  defaultTestRunner: z.enum(SUPPORTED_TEST_RUNNERS_LIST).optional(),
  allowDevelopmentBuild: z.literal(true).optional(),

  reactDebugChannel: z.boolean().optional(),
  instantInsights: z
    .object({
      validationLevel: z
        .enum([
          'warning',
          'manual-warning',
          'experimental-error',
          'experimental-manual-error',
        ])
        .optional(),
    })
    .optional(),
  devValidationWorker: z.boolean().optional(),
  staticGenerationRetryCount: z.number().int().optional(),
  staticGenerationMaxConcurrency: z.number().int().optional(),
  staticGenerationMinPagesPerWorker: z.number().int().optional(),
  staticGenerationAdaptive: z.boolean().optional(),
  typedEnv: z.boolean().optional(),
  serverComponentsHmrCache: z.boolean().optional(),
  serverComponentsHmrCancellation: z.boolean().optional(),
  sequentialTaskScheduling: z
    .enum(['unstable_timer', 'unstable_immediate', 'unstable_message-port'])
    .optional(),
  authInterrupts: z.boolean().optional(),
  useCache: z.boolean().optional(),
  durableUseCacheEntries: z.boolean().optional(),
  useCacheStaticRootParamTracking: z.boolean().optional(),
  useCacheTimeout: z.number().positive().optional(),
  slowModuleDetection: z
    .object({
      buildTimeThresholdMs: z.number().int(),
    })
    .optional(),
  globalNotFound: z.boolean().optional(),
  explicitParallelRouteChildren: z.boolean().optional(),
  strictRouteMatching: z.boolean().optional(),
  turbopackRustReactCompiler: z.boolean().optional(),
  browserDebugInfoInTerminal: z
    .union([
      z.boolean(),
      z.enum(['error', 'warn', 'verbose']),
      z.object({
        level: z.enum(['error', 'warn', 'verbose']).optional(),
        depthLimit: z.number().int().positive().optional(),
        edgeLimit: z.number().int().positive().optional(),
        showSourceLocation: z.boolean().optional(),
      }),
    ])
    .optional(),
  hideLogsAfterAbort: z.boolean().optional(),
  runtimeServerDeploymentId: z.boolean().optional(),
  supportsImmutableAssets: z.boolean().optional(),
  deferredEntries: z.array(z.string()).optional(),
  onBeforeDeferredEntries: z.function().returns(z.promise(z.void())).optional(),
  reportSystemEnvInlining: z.enum(['warn', 'error']).optional(),
}

export const configSchema: zod.ZodType<NextConfig> = z.lazy(() =>
  z.strictObject({
    adapterPath: z.string().optional(),
    agentRules: z.boolean().optional(),
    allowedDevOrigins: z.array(z.string()).optional(),
    assetPrefix: z.string().optional(),
    basePath: z.string().optional(),
    bundlePagesRouterDependencies: z.boolean().optional(),
    cacheComponents: z.boolean().optional(),
    cacheHandler: z.string().min(1).optional(),
    cacheHandlers: z.record(z.string(), z.string().optional()).optional(),
    cacheLife: z
      .record(
        z.object({
          stale: z.number().optional(),
          revalidate: z.number().optional(),
          expire: z.number().optional(),
        })
      )
      .optional(),
    cacheMaxMemorySize: z.number().optional(),
    cleanDistDir: z.boolean().optional(),
    compiler: z
      .strictObject({
        emotion: z
          .union([
            z.boolean(),
            z.object({
              sourceMap: z.boolean().optional(),
              autoLabel: z
                .union([
                  z.literal('always'),
                  z.literal('dev-only'),
                  z.literal('never'),
                ])
                .optional(),
              labelFormat: z.string().min(1).optional(),
              importMap: z
                .record(
                  z.string(),
                  z.record(
                    z.string(),
                    z.object({
                      canonicalImport: z
                        .tuple([z.string(), z.string()])
                        .optional(),
                      styledBaseImport: z
                        .tuple([z.string(), z.string()])
                        .optional(),
                    })
                  )
                )
                .optional(),
            }),
          ])
          .optional(),
        reactRemoveProperties: z
          .union([
            z.boolean().optional(),
            z.object({
              properties: z.array(z.string()).optional(),
            }),
          ])
          .optional(),
        relay: z
          .object({
            src: z.string(),
            artifactDirectory: z.string().optional(),
            language: z.enum(['javascript', 'typescript', 'flow']).optional(),
            eagerEsModules: z.boolean().optional(),
          })
          .optional(),
        removeConsole: z
          .union([
            z.boolean().optional(),
            z.object({
              exclude: z.array(z.string()).min(1).optional(),
            }),
          ])
          .optional(),
        styledComponents: z.union([
          z.boolean().optional(),
          z.object({
            displayName: z.boolean().optional(),
            topLevelImportPaths: z.array(z.string()).optional(),
            ssr: z.boolean().optional(),
            fileName: z.boolean().optional(),
            meaninglessFileNames: z.array(z.string()).optional(),
            minify: z.boolean().optional(),
            transpileTemplateLiterals: z.boolean().optional(),
            namespace: z.string().min(1).optional(),
            pure: z.boolean().optional(),
            cssProp: z.boolean().optional(),
          }),
        ]),
        styledJsx: z.union([
          z.boolean().optional(),
          z.object({
            useLightningcss: z.boolean().optional(),
          }),
        ]),
        define: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
          .optional(),
        defineServer: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
          .optional(),
        runAfterProductionCompile: z
          .function()
          .returns(z.promise(z.void()))
          .optional(),
      })
      .optional(),
    compress: z.boolean().optional(),
    configOrigin: z.string().optional(),
    crossOrigin: z
      .union([z.literal('anonymous'), z.literal('use-credentials')])
      .optional(),
    deprecated: z
      .strictObject({
        looseRouteMatching: z.literal(true).optional(),
      })
      .optional(),
    deploymentId: z.string().optional(),
    supportsImmutableAssets: z.boolean().optional(),
    outputHashSalt: z.string().optional(),
    devIndicators: z
      .union([
        z.object({
          position: z
            .union([
              z.literal('bottom-left'),
              z.literal('bottom-right'),
              z.literal('top-left'),
              z.literal('top-right'),
            ])
            .optional(),
        }),
        z.literal(false),
      ])
      .optional(),
    distDir: z.string().min(1).optional(),
    env: z.record(z.string(), z.union([z.string(), z.undefined()])).optional(),
    enablePrerenderSourceMaps: z.boolean().optional(),
    excludeDefaultMomentLocales: z.boolean().optional(),
    experimental: z.strictObject(experimentalSchema).optional(),
    exportPathMap: z
      .function()
      .args(
        zExportMap,
        z.object({
          dev: z.boolean(),
          dir: z.string(),
          outDir: z.string().nullable(),
          distDir: z.string(),
          buildId: z.string(),
        })
      )
      .returns(z.union([zExportMap, z.promise(zExportMap)]))
      .optional(),
    generateBuildId: z
      .function()
      .args()
      .returns(
        z.union([
          z.string(),
          z.null(),
          z.promise(z.union([z.string(), z.null()])),
        ])
      )
      .optional(),
    generateEtags: z.boolean().optional(),
    headers: z
      .function()
      .args()
      .returns(z.promise(z.array(zHeader)))
      .optional(),
    htmlLimitedBots: z.instanceof(RegExp).optional(),
    httpAgentOptions: z
      .strictObject({ keepAlive: z.boolean().optional() })
      .optional(),
    i18n: z
      .strictObject({
        defaultLocale: z.string().min(1),
        domains: z
          .array(
            z.strictObject({
              defaultLocale: z.string().min(1),
              domain: z.string().min(1),
              http: z.literal(true).optional(),
              locales: z.array(z.string().min(1)).optional(),
            })
          )
          .optional(),
        localeDetection: z.literal(false).optional(),
        locales: z.array(z.string().min(1)),
      })
      .nullable()
      .optional(),
    images: z
      .strictObject({
        localPatterns: z
          .array(
            z.strictObject({
              pathname: z.string().optional(),
              search: z.string().optional(),
            })
          )
          .max(25)
          .optional(),
        remotePatterns: z
          .array(
            z.union([
              z.instanceof(URL),
              z.strictObject({
                hostname: z.string(),
                pathname: z.string().optional(),
                port: z.string().max(5).optional(),
                protocol: z.enum(['http', 'https']).optional(),
                search: z.string().optional(),
              }),
            ])
          )
          .max(50)
          .optional(),
        unoptimized: z.boolean().optional(),
        customCacheHandler: z.boolean().optional(),
        contentSecurityPolicy: z.string().optional(),
        contentDispositionType: z.enum(['inline', 'attachment']).optional(),
        dangerouslyAllowSVG: z.boolean().optional(),
        dangerouslyAllowLocalIP: z.boolean().optional(),
        deviceSizes: z
          .array(z.number().int().gte(1).lte(10000))
          .max(25)
          .optional(),
        disableStaticImages: z.boolean().optional(),
        domains: z.array(z.string()).max(50).optional(),
        formats: z
          .array(z.enum(['image/avif', 'image/webp']))
          .max(4)
          .optional(),
        imageSizes: z
          .array(z.number().int().gte(1).lte(10000))
          .min(0)
          .max(25)
          .optional(),
        loader: z.enum(VALID_LOADERS).optional(),
        loaderFile: z.string().optional(),
        maximumDiskCacheSize: z.number().int().min(0).optional(),
        maximumRedirects: z.number().int().min(0).max(20).optional(),
        maximumResponseBody: z
          .number()
          .int()
          .min(1)
          .max(Number.MAX_SAFE_INTEGER)
          .optional(),
        minimumCacheTTL: z.number().int().gte(0).optional(),
        path: z.string().optional(),
        qualities: z
          .array(z.number().int().gte(1).lte(100))
          .min(1)
          .max(20)
          .optional(),
      })
      .optional(),
    logging: z
      .union([
        z.object({
          fetches: z
            .object({
              fullUrl: z.boolean().optional(),
              hmrRefreshes: z.boolean().optional(),
            })
            .optional(),
          incomingRequests: z
            .union([
              z.boolean(),
              z.object({
                ignore: z.array(z.instanceof(RegExp)),
              }),
            ])
            .optional(),
          serverFunctions: z.boolean().optional(),
          browserToTerminal: z
            .union([z.boolean(), z.enum(['error', 'warn'])])
            .optional(),
        }),
        z.literal(false),
      ])
      .optional(),
    modularizeImports: z
      .record(
        z.string(),
        z.object({
          transform: z.union([z.string(), z.record(z.string(), z.string())]),
          preventFullImport: z.boolean().optional(),
          skipDefaultConversion: z.boolean().optional(),
        })
      )
      .optional(),
    onDemandEntries: z
      .strictObject({
        maxInactiveAge: z.number().optional(),
        pagesBufferLength: z.number().optional(),
      })
      .optional(),
    output: z.enum(['standalone', 'export']).optional(),
    outputFileTracingRoot: z.string().optional(),
    outputFileTracingExcludes: z
      .record(z.string(), z.array(z.string()))
      .optional(),
    outputFileTracingIncludes: z
      .record(z.string(), z.array(z.string()))
      .optional(),
    pageExtensions: z.array(z.string()).min(1).optional(),
    instrumentationClientInject: z.array(z.string()).optional(),
    instrumentationInject: z.array(z.string()).optional(),
    partialPrefetching: z.boolean().optional(),
    poweredByHeader: z.boolean().optional(),
    productionBrowserSourceMaps: z.boolean().optional(),
    reactCompiler: z.union([
      z.boolean(),
      z
        .object({
          compilationMode: z.enum(['infer', 'annotation', 'all']).optional(),
          environment: z
            .object({
              enablePreserveExistingMemoizationGuarantees: z
                .boolean()
                .optional(),
            })
            .optional(),
          panicThreshold: z
            .enum(['none', 'critical_errors', 'all_errors'])
            .optional(),
        })
        .optional(),
    ]),
    reactProductionProfiling: z.boolean().optional(),
    reactStrictMode: z.boolean().nullable().optional(),
    reactMaxHeadersLength: z.number().nonnegative().int().optional(),
    redirects: z
      .function()
      .args()
      .returns(z.promise(z.array(zRedirect)))
      .optional(),
    rewrites: z
      .function()
      .args()
      .returns(
        z.promise(
          z.union([
            z.array(zRewrite),
            z.object({
              beforeFiles: z.array(zRewrite),
              afterFiles: z.array(zRewrite),
              fallback: z.array(zRewrite),
            }),
          ])
        )
      )
      .optional(),
    // sassOptions properties are unknown besides implementation, use z.any() here
    sassOptions: z
      .object({
        implementation: z.string().optional(),
      })
      .catchall(z.any())
      .optional(),
    serverExternalPackages: z.array(z.string()).optional(),
    skipMiddlewareUrlNormalize: z.boolean().optional(),
    skipProxyUrlNormalize: z.boolean().optional(),
    skipTrailingSlashRedirect: z.boolean().optional(),
    staticPageGenerationTimeout: z.number().optional(),
    expireTime: z.number().optional(),
    target: z.string().optional(),
    trailingSlash: z.boolean().optional(),
    transpilePackages: z.array(z.string()).optional(),
    turbopack: zTurbopackConfig.optional(),
    typescript: z
      .strictObject({
        ignoreBuildErrors: z.boolean().optional(),
        tsconfigPath: z.string().min(1).optional(),
      })
      .optional(),
    typedRoutes: z.boolean().optional(),
    useFileSystemPublicRoutes: z.boolean().optional(),
    // The webpack config type is unknown, use z.any() here
    webpack: z.any().nullable().optional(),
    watchOptions: z
      .strictObject({
        pollIntervalMs: z.number().positive().finite().optional(),
      })
      .optional(),
  })
)
