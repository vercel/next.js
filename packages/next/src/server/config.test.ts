import { mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { pathToFileURL } from 'url'
import {
  PHASE_INFO,
  PHASE_PRODUCTION_BUILD,
  PHASE_PRODUCTION_SERVER,
} from '../api/constants'
import {
  getStrictRouteMatchingDefaultWarning,
  STRICT_ROUTE_MATCHING_DEFAULT_WARNING,
} from './lib/router-utils/strict-route-matching-config'
import { configSchema } from './config-schema'
import { normalizeConfig } from './config-shared'
import type { NextConfig, NextConfigComplete } from './config-shared'

describe('loadConfig', () => {
  let loadConfig: typeof import('./config').default

  beforeEach(async () => {
    // Reset the module cache to ensure each test gets a fresh config load
    // This is important because config.ts now has a module-level configCache
    jest.resetModules()

    // Dynamically import the module after reset to get a fresh instance
    loadConfig = (await import('./config')).default
  })

  it.each([
    { configured: undefined, maximum: 8 },
    { configured: 4, maximum: 4 },
    { configured: 15, maximum: 15 },
  ])(
    'loads the adaptive concurrency setting $configured as $maximum',
    async ({ configured, maximum }) => {
      const config = await loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
        customConfig: {
          experimental: {
            staticGenerationAdaptive: true,
            staticGenerationMaxConcurrency: configured,
          },
        },
      })
      expect(config.experimental.staticGenerationMaxConcurrency).toBe(maximum)
    }
  )

  it('passes the static generation default to config callbacks', async () => {
    const config: NextConfig = await normalizeConfig(
      PHASE_PRODUCTION_BUILD,
      (_phase: string, { defaultConfig }: { defaultConfig: NextConfig }) => ({
        experimental: {
          staticGenerationMaxConcurrency: Math.min(
            4,
            Number(defaultConfig.experimental?.staticGenerationMaxConcurrency)
          ),
        },
      })
    )
    expect(config.experimental?.staticGenerationMaxConcurrency).toBe(4)
  })

  it.each([
    { adaptive: false, limit: 4, maximum: 4 },
    { adaptive: true, limit: 4, maximum: 4 },
    { adaptive: true, limit: undefined, maximum: 8 },
  ])(
    'passes the default cap to adapters selecting adaptive=$adaptive and limit=$limit',
    async ({ adaptive, limit, maximum }) => {
      // Jest resolves the adapter's dynamic import as a file URL.
      const adapterPath = __filename
      const adapterUrl = pathToFileURL(adapterPath).href
      const modifyConfig = jest.fn((config: NextConfigComplete) => ({
        ...config,
        experimental: {
          ...config.experimental,
          staticGenerationAdaptive: adaptive,
          ...(limit === undefined
            ? {}
            : {
                staticGenerationMaxConcurrency: Math.min(
                  Number(config.experimental.staticGenerationMaxConcurrency),
                  limit
                ),
              }),
        },
      }))
      jest.doMock(
        adapterUrl,
        () => ({ name: 'adaptive-cap-test', modifyConfig }),
        { virtual: true }
      )
      try {
        const config = await loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
          customConfig: {
            adapterPath,
            experimental: { staticGenerationAdaptive: false },
          },
        })
        expect(modifyConfig).toHaveBeenCalledTimes(1)
        expect(
          modifyConfig.mock.calls[0][0].experimental
            .staticGenerationMaxConcurrency
        ).toBe(8)
        expect(config.experimental.staticGenerationAdaptive).toBe(adaptive)
        expect(config.experimental.staticGenerationMaxConcurrency).toBe(maximum)
      } finally {
        jest.dontMock(adapterUrl)
      }
    }
  )

  it.each([true, false])(
    'links removed experimental.dynamicIO=%s to the migration guide',
    async (dynamicIO) => {
      const dir = await mkdtemp(join(tmpdir(), 'next-config-dynamic-io-'))
      const previousMode = process.env.__NEXT_TEST_MODE
      process.env.__NEXT_TEST_MODE = 'jest'

      try {
        await writeFile(
          join(dir, 'next.config.js'),
          `module.exports = ${JSON.stringify({ experimental: { dynamicIO } })}`
        )

        await expect(
          loadConfig(PHASE_PRODUCTION_BUILD, dir, { silent: false })
        ).rejects.toThrow(
          'Learn more: https://nextjs.org/docs/app/guides/migrating-to-cache-components'
        )
      } finally {
        if (previousMode === undefined) {
          delete process.env.__NEXT_TEST_MODE
        } else {
          process.env.__NEXT_TEST_MODE = previousMode
        }
        await rm(dir, { recursive: true, force: true })
      }
    }
  )

  describe('experimental.turbopackPluginRuntimeStrategy', () => {
    const originalVersions = Object.getOwnPropertyDescriptor(
      process,
      'versions'
    )!

    beforeEach(() => {
      jest.spyOn(console, 'warn').mockImplementation(() => {})
    })

    afterEach(() => {
      Object.defineProperty(process, 'versions', originalVersions)
      jest.restoreAllMocks()
    })

    function loadWithStrategy(
      node: string,
      strategy: 'auto' | 'workerThreads' | 'childProcesses'
    ) {
      Object.defineProperty(process, 'versions', {
        value: { ...process.versions, node },
      })
      return loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
        customConfig: {
          experimental: { turbopackPluginRuntimeStrategy: strategy },
        },
      })
    }

    it('falls back silently for auto on affected Node.js versions', async () => {
      const result = await loadWithStrategy('24.13.1', 'auto')
      expect(result.experimental.turbopackPluginRuntimeStrategy).toBe(
        'childProcesses'
      )
      expect(console.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('turbopackPluginRuntimeStrategy')
      )
    })

    it('uses worker threads for auto on unaffected Node.js versions', async () => {
      const result = await loadWithStrategy('22.24.0', 'auto')
      expect(result.experimental.turbopackPluginRuntimeStrategy).toBe(
        'workerThreads'
      )
    })

    it.each(['22.24.0', '24.13.1'])(
      'defaults to child processes silently on Node.js %s',
      async (node) => {
        Object.defineProperty(process, 'versions', {
          value: { ...process.versions, node },
        })
        const result = await loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
          customConfig: {},
        })
        expect(result.experimental.turbopackPluginRuntimeStrategy).toBe(
          'childProcesses'
        )
        expect(console.warn).not.toHaveBeenCalledWith(
          expect.stringContaining('turbopackPluginRuntimeStrategy')
        )
      }
    )

    it('forces worker threads on affected Node.js versions with a warning', async () => {
      const result = await loadWithStrategy('24.13.1', 'workerThreads')
      expect(result.experimental.turbopackPluginRuntimeStrategy).toBe(
        'workerThreads'
      )
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining('bypassing protection')
      )
    })

    it('forces child processes on unaffected Node.js versions', async () => {
      const result = await loadWithStrategy('22.24.0', 'childProcesses')
      expect(result.experimental.turbopackPluginRuntimeStrategy).toBe(
        'childProcesses'
      )
    })

    it('maps deprecated forceWorkerThreads to workerThreads with a warning', async () => {
      Object.defineProperty(process, 'versions', {
        value: { ...process.versions, node: '24.13.1' },
      })
      const result = await loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
        customConfig: {
          experimental: {
            turbopackPluginRuntimeStrategy:
              'forceWorkerThreads' as unknown as 'workerThreads',
          },
        },
      })
      expect(result.experimental.turbopackPluginRuntimeStrategy).toBe(
        'workerThreads'
      )
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining("'forceWorkerThreads'` is deprecated")
      )
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining('bypassing protection')
      )
    })
  })

  describe('nextConfig.images defaults', () => {
    it('should assign a `images.remotePatterns` when using assetPrefix', async () => {
      const result = await loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
        customConfig: {
          assetPrefix: 'https://cdn.example.com',
          images: {
            formats: ['image/webp'],
          },
        },
      })

      expect(result.images.remotePatterns).toMatchInlineSnapshot(`
        [
          {
            "hostname": "cdn.example.com",
            "port": "",
            "protocol": "https",
          },
        ]
      `)
    })

    it('should not assign a duplicate `images.remotePatterns` value when using assetPrefix', async () => {
      let result = await loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
        customConfig: {
          assetPrefix: 'https://cdn.example.com',
          images: {
            formats: ['image/webp'],
            remotePatterns: [
              {
                hostname: 'cdn.example.com',
                port: '',
                protocol: 'https',
              },
            ],
          },
        },
      })

      expect(result.images.remotePatterns.length).toBe(1)

      result = await loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
        customConfig: {
          assetPrefix: 'https://cdn.example.com/foobar',
          images: {
            formats: ['image/webp'],
            remotePatterns: [
              {
                hostname: 'cdn.example.com',
                port: '',
                protocol: 'https',
              },
            ],
          },
        },
      })

      expect(result.images.remotePatterns.length).toBe(1)
    })
  })

  describe('canary-only features', () => {
    beforeAll(() => {
      process.env.__NEXT_VERSION = '14.2.0'
    })

    afterAll(() => {
      delete process.env.__NEXT_VERSION
    })

    it('errors when using PPR if not in canary', async () => {
      await expect(
        loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
          customConfig: {
            experimental: {
              ppr: true,
            },
          },
        })
      ).rejects.toThrow(
        /`experimental\.ppr` has been merged into `cacheComponents`/
      )
    })
  })
  describe('with a canary version', () => {
    beforeAll(() => {
      process.env.__NEXT_VERSION = '15.4.0-canary.35'
    })

    afterAll(() => {
      delete process.env.__NEXT_VERSION
    })

    it('errors when ppr is set to incremental', async () => {
      await expect(
        loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
          customConfig: {
            experimental: {
              ppr: 'incremental',
            },
          },
        })
      ).rejects.toThrow(
        /`experimental\.ppr` has been merged into `cacheComponents`/
      )
    })
  })

  describe('middleware to proxy config key rename backward/forward compatibility', () => {
    it('should copy `skipMiddlewareUrlNormalize value` to `skipProxyUrlNormalize`', async () => {
      const result = await loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
        customConfig: {
          skipMiddlewareUrlNormalize: true,
        },
      })

      expect(result.skipProxyUrlNormalize).toBe(true)
    })

    it('should copy `experimental.middlewarePrefetch` to `experimental.proxyPrefetch`', async () => {
      const result = await loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
        customConfig: {
          experimental: {
            middlewarePrefetch: 'strict',
          },
        },
      })

      expect(result.experimental.proxyPrefetch).toBe('strict')
    })

    it('should copy `experimental.externalMiddlewareRewritesResolve` to `experimental.externalProxyRewritesResolve`', async () => {
      const result = await loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
        customConfig: {
          experimental: {
            externalMiddlewareRewritesResolve: true,
          },
        },
      })

      expect(result.experimental.externalProxyRewritesResolve).toBe(true)
    })

    it('should copy `skipProxyUrlNormalize` to `skipMiddlewareUrlNormalize`', async () => {
      const result = await loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
        customConfig: {
          skipProxyUrlNormalize: true,
        },
      })

      expect(result.skipMiddlewareUrlNormalize).toBe(true)
      expect(result.skipProxyUrlNormalize).toBe(true)
    })

    it('should copy `experimental.proxyPrefetch` to `experimental.middlewarePrefetch`', async () => {
      const result = await loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
        customConfig: {
          experimental: {
            proxyPrefetch: 'strict',
          },
        },
      })

      expect(result.experimental.middlewarePrefetch).toBe('strict')
      expect(result.experimental.proxyPrefetch).toBe('strict')
    })

    it('should copy `experimental.externalProxyRewritesResolve` to `experimental.externalMiddlewareRewritesResolve`', async () => {
      const result = await loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
        customConfig: {
          experimental: {
            externalProxyRewritesResolve: true,
          },
        },
      })

      expect(result.experimental.externalMiddlewareRewritesResolve).toBe(true)
      expect(result.experimental.externalProxyRewritesResolve).toBe(true)
    })
  })

  describe('parallel route matching flags', () => {
    it('enables strict route matching by default and exposes the opt-out warning', async () => {
      const result = await loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
        customConfig: {},
      })

      expect(result.experimental.strictRouteMatching).toBe(true)
      expect(getStrictRouteMatchingDefaultWarning(result)).toBe(
        STRICT_ROUTE_MATCHING_DEFAULT_WARNING
      )
    })

    it('allows loose route matching through the deprecated opt-out', async () => {
      const result = await loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
        customConfig: {
          deprecated: {
            looseRouteMatching: true,
          },
        },
      })

      expect(result.experimental.strictRouteMatching).toBe(false)
      expect(getStrictRouteMatchingDefaultWarning(result)).toBeUndefined()
    })

    it('only accepts true for the deprecated opt-out', () => {
      expect(
        configSchema.safeParse({
          deprecated: { looseRouteMatching: true },
        }).success
      ).toBe(true)
      expect(
        configSchema.safeParse({
          deprecated: { looseRouteMatching: false },
        }).success
      ).toBe(false)
    })

    it('disables strict route matching when explicit children detection is disabled', async () => {
      const result = await loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
        customConfig: {
          experimental: {
            explicitParallelRouteChildren: false,
          },
        },
      })

      expect(result.experimental.explicitParallelRouteChildren).toBe(false)
      expect(result.experimental.strictRouteMatching).toBe(false)
      expect(getStrictRouteMatchingDefaultWarning(result)).toBeUndefined()
    })
  })

  describe('cacheHandlers validation', () => {
    it('should reject invalid keys', async () => {
      const invalidKeys = [
        'abc123',
        'abc_123',
        'abc.def',
        'handler!',
        '123handler',
        'handler123',
      ]

      for (const key of invalidKeys) {
        await expect(
          loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
            customConfig: {
              cacheHandlers: {
                [key]: __filename,
              },
            },
          })
        ).rejects.toThrow(/key must only use characters a-z and -/)
      }
    })

    it('should accept valid keys', async () => {
      const result = await loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
        customConfig: {
          cacheHandlers: {
            abc: __filename,
            'valid-handler': __filename,
            'abc-def': __filename,
          },
        },
      })
      expect(result.cacheHandlers).toBeDefined()
      expect(result.cacheHandlers?.['abc']).toBeDefined()
      expect(result.cacheHandlers?.['valid-handler']).toBeDefined()
      expect(result.cacheHandlers?.['abc-def']).toBeDefined()
    })
  })

  describe('partialPrefetching validation', () => {
    const warning = [
      '⚠ `cacheComponents` is enabled without a corresponding `partialPrefetching` option. Set `partialPrefetching` to either `true` or `false`.',
      "The only reason to set `partialPrefetching` to `false` is if you're migrating an older Cache Components app. The initial release of Cache Components did not include Partial Prefetching. New projects should enable both Cache Components and Partial Prefetching.",
      'Both Cache Components and Partial Prefetching will be enabled everywhere in the next major release, and the old configurations will be removed.',
      'Learn more: https://nextjs.org/docs/app/guides/adopting-partial-prefetching',
    ].join('\n\n')

    afterEach(() => {
      jest.restoreAllMocks()
    })

    it('warns when cacheComponents is enabled without partialPrefetching', async () => {
      const consoleWarn = jest
        .spyOn(console, 'warn')
        .mockImplementation(() => {})

      await loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
        customConfig: {
          cacheComponents: true,
        },
        silent: false,
      })

      expect(consoleWarn).toHaveBeenCalledWith(warning)
    })

    it.each([true, false])(
      'does not warn when partialPrefetching is explicitly set to %s',
      async (partialPrefetching) => {
        const consoleWarn = jest
          .spyOn(console, 'warn')
          .mockImplementation(() => {})

        await loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
          customConfig: {
            cacheComponents: true,
            partialPrefetching,
          },
          silent: false,
        })

        expect(consoleWarn).not.toHaveBeenCalledWith(
          expect.stringContaining(warning)
        )
      }
    )
  })

  describe('experimental.cssChunking bundler validation', () => {
    it('should not validate `cssChunking` during `next info`', async () => {
      const result = await loadConfig(PHASE_INFO, __dirname, {
        customConfig: { experimental: { cssChunking: 'graph' } },
      })
      expect(result.experimental.cssChunking).toBe('graph')
    })
  })

  describe('turbopack module federation configuration', () => {
    const parse = (turbopackModuleFederation: Record<string, unknown>) =>
      configSchema.safeParse({ experimental: { turbopackModuleFederation } })

    it('accepts supported script and provider options', () => {
      expect(
        parse({
          name: 'host',
          remotes: [
            'catalog@/remote.js',
            { other: { external: ['other@/other.js'], shareScope: 'named' } },
          ],
          shared: [
            'react',
            { renderer: { import: 'react-dom', version: '19.0.0' } },
          ],
        }).success
      ).toBe(true)
      expect(parse({}).success).toBe(true)
    })

    it('accepts producer options when a container name is provided', () => {
      const producer = {
        filename: 'remoteEntry.js',
        exposes: { './item': './item.js' },
      }
      expect(parse({ ...producer, name: 'producer' }).success).toBe(true)
      expect(parse(producer).success).toBe(false)
    })

    it('accepts consumer negotiation and unversioned provider options', () => {
      expect(
        parse({
          shared: {
            react: {
              packageName: 'react',
              requiredVersion: '^19',
              singleton: true,
              strictVersion: true,
            },
            renderer: { requiredVersion: false, version: false },
          },
        }).success
      ).toBe(true)
      expect(parse({ shared: { react: { version: true } } }).success).toBe(
        false
      )
    })

    it('validates the effective share scope of duplicate script remotes', () => {
      expect(
        parse({
          shareScope: 'named',
          remotes: [
            'catalog@/first.js',
            { catalog: { external: 'other@/second.js', shareScope: 'named' } },
          ],
        }).success
      ).toBe(true)

      const result = parse({
        remotes: [
          'catalog@/first.js',
          { catalog: { external: 'other@/second.js', shareScope: 'named' } },
        ],
      })
      expect(result.success).toBe(false)
      expect(JSON.stringify(result.error?.issues)).toContain(
        "Module Federation remote 'catalog' uses conflicting share scopes"
      )
    })

    it.each(['no-separator', 'catalog@', '@/remote.js'])(
      'explains the malformed script remote %s',
      (remote) => {
        const result = parse({ remotes: { catalog: remote } })
        expect(result.success).toBe(false)
        const issues = JSON.stringify(result.error?.issues)
        expect(issues).toContain('globalName@url')
        expect(issues).not.toContain('Manifest must be')
      }
    )
  })

  describe('turbopackModuleFederation manifest remotes', () => {
    const parse = (remotes: unknown) =>
      configSchema.safeParse({
        experimental: { turbopackModuleFederation: { remotes } },
      })

    it('accepts bare and object manifests alongside scripts', () => {
      expect(
        parse({
          catalog: 'https://example.com/mf-manifest.json?v=1#hash',
          cart: {
            manifest: 'https://example.com/cart.json',
            shareScope: 'feature',
          },
          legacy: { external: 'legacy@/remoteEntry.js' },
        }).success
      ).toBe(true)
    })

    it.each([
      'https://example.com/remoteEntry.js',
      'HTTPS://user:pass@example.com/mf-manifest.json',
      'https://',
      { manifest: 'file:///tmp/mf-manifest.json' },
    ])('explains an invalid manifest remote: %j', (remote) => {
      const result = parse({ catalog: remote })
      expect(result.success).toBe(false)
      const issues = JSON.stringify(result.error?.issues)
      expect(issues).toContain('Manifest must be an http(s) URL')
      if (typeof remote === 'string')
        expect(issues).not.toContain('globalName@url')
    })

    it.each([
      {
        remotes: [
          { catalog: 'https://example.com/mf.json' },
          { catalog: { manifest: 'https://example.com/fallback.json' } },
        ],
      },
      {
        remotes: [
          { catalog: 'https://example.com/mf.json' },
          'catalog@/fallback.js',
        ],
      },
      {
        remotes: [
          'catalog@/first.js',
          { catalog: { manifest: 'https://example.com/mf.json' } },
        ],
      },
    ])('rejects a repeated manifest alias: %j', ({ remotes }) => {
      const result = parse(remotes)
      expect(result.success).toBe(false)
      expect(JSON.stringify(result.error?.issues)).toContain(
        'cannot repeat a manifest alias'
      )
    })
  })

  describe('experimental.turbopackModuleFederation.dts', () => {
    const producer = {
      name: 'remote',
      exposes: { './Widget': './src/Widget.tsx' },
    }
    const parse = (federation: Record<string, unknown>) =>
      configSchema.safeParse({
        experimental: { turbopackModuleFederation: federation },
      })

    it('accepts disabled and supported producer generation options', () => {
      expect(parse({ dts: false })).toHaveProperty('success', true)
      expect(
        parse({ ...producer, dts: { generateTypes: true } })
      ).toHaveProperty('success', true)
      expect(
        parse({
          ...producer,
          dts: {
            generateTypes: {
              tsConfigPath: './configs/tsconfig.json',
              abortOnError: false,
              extractThirdParty: true,
              extractRemoteTypes: false,
            },
          },
        })
      ).toHaveProperty('success', true)
    })

    it('rejects host generation, unsupported options and unsafe paths', () => {
      for (const federation of [
        { dts: { generateTypes: true } },
        { ...producer, dts: true },
        { ...producer, dts: { consumeTypes: true, generateTypes: true } },
        { ...producer, dts: { generateTypes: { outputDir: '/tmp' } } },
        { ...producer, dts: { generateTypes: false } },
        {
          ...producer,
          dts: { generateTypes: { tsConfigPath: '../secret.json' } },
        },
        {
          ...producer,
          dts: { generateTypes: { tsConfigPath: 'C:\\secret.json' } },
        },
      ]) {
        expect(parse(federation)).toHaveProperty('success', false)
      }
    })
  })

  describe('instrumentationInject', () => {
    it('defaults to an empty array, so modifyConfig can push to it', async () => {
      const result = await loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
        customConfig: {},
      })
      expect(result.instrumentationInject).toEqual([])
    })

    it('gives each load its own array, so a push does not leak into later loads', async () => {
      const first = await loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
        customConfig: {},
      })
      first.instrumentationInject.push('./x.js')
      first.instrumentationClientInject.push('./y.js')

      const second = await loadConfig(PHASE_PRODUCTION_SERVER, __dirname, {
        customConfig: {},
      })
      expect(second).toMatchObject({
        instrumentationInject: [],
        instrumentationClientInject: [],
      })
    })

    it('is accepted by the config schema', () => {
      expect(
        configSchema.safeParse({ instrumentationInject: ['./script.js'] })
          .success
      ).toBe(true)
      expect(
        configSchema.safeParse({ instrumentationInject: 'script.js' }).success
      ).toBe(false)
    })
  })

  describe('agentFeedback', () => {
    afterEach(() => {
      jest.restoreAllMocks()
    })

    it('defaults to false without warning', async () => {
      const consoleWarn = jest
        .spyOn(console, 'warn')
        .mockImplementation(() => {})

      const result = await loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
        customConfig: {},
        silent: false,
      })

      expect(result.agentFeedback).toBe(false)
      expect(consoleWarn).not.toHaveBeenCalledWith(
        expect.stringContaining('agentFeedback')
      )
    })

    it.each([true, false])(
      'accepts top-level agentFeedback=%s without warning',
      async (agentFeedback) => {
        const consoleWarn = jest
          .spyOn(console, 'warn')
          .mockImplementation(() => {})

        const result = await loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
          customConfig: { agentFeedback },
          silent: false,
        })

        expect(result.agentFeedback).toBe(agentFeedback)
        expect(consoleWarn).not.toHaveBeenCalledWith(
          expect.stringContaining('agentFeedback')
        )
      }
    )

    it.each([true, false])(
      'warns and copies deprecated experimental.agentFeedback=%s',
      async (agentFeedback) => {
        const consoleWarn = jest
          .spyOn(console, 'warn')
          .mockImplementation(() => {})

        const result = await loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
          customConfig: { experimental: { agentFeedback } },
          silent: false,
        })

        expect(result.agentFeedback).toBe(agentFeedback)
        expect(consoleWarn).toHaveBeenCalledWith(
          expect.stringContaining(
            '`experimental.agentFeedback` has been moved to `agentFeedback`'
          )
        )
      }
    )

    it.each([
      { topLevel: false, legacy: true },
      { topLevel: true, legacy: false },
    ])(
      'prefers top-level agentFeedback=$topLevel over experimental.agentFeedback=$legacy while still warning',
      async ({ topLevel, legacy }) => {
        const consoleWarn = jest
          .spyOn(console, 'warn')
          .mockImplementation(() => {})

        const result = await loadConfig(PHASE_PRODUCTION_BUILD, __dirname, {
          customConfig: {
            agentFeedback: topLevel,
            experimental: { agentFeedback: legacy },
          },
          silent: false,
        })

        expect(result.agentFeedback).toBe(topLevel)
        expect(consoleWarn).toHaveBeenCalledWith(
          expect.stringContaining(
            '`experimental.agentFeedback` has been moved to `agentFeedback`'
          )
        )
      }
    )
  })
})
