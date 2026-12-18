import { isNextDeploy, nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

const describeTurbopack =
  process.env.IS_TURBOPACK_TEST && !process.env.__NEXT_CACHE_COMPONENTS
    ? describe
    : describe.skip

describeTurbopack('enhanced federation runtime configuration', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    packageJson: { name: 'inferred-federation-host' },
    dependencies: { '@module-federation/runtime-tools': '2.9.0' },
  })

  it('accepts JSON runtime-plugin params and rejects values that cannot be serialized', () => {
    // Loading the schema at runtime avoids coupling this test to its generated .d.ts.
    const { configSchema } = require('next/dist/server/config-schema') as {
      configSchema: { safeParse: (value: unknown) => { success: boolean } }
    }
    const valid = (params: unknown) =>
      configSchema.safeParse({
        experimental: {
          turbopackModuleFederation: {
            name: 'host',
            runtimePlugins: [['./plugin.js', params]],
          },
        },
      }).success

    for (const params of [
      null,
      false,
      42,
      'value',
      ['x', 2],
      { nested: [null, true] },
    ]) {
      expect(valid(params)).toBe(true)
    }
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    for (const params of [undefined, NaN, () => {}, cyclic, new Date()]) {
      expect(valid(params)).toBe(false)
    }
  })

  it('validates manifest URL objects without changing legacy script remotes', () => {
    const { configSchema } = require('next/dist/server/config-schema') as {
      configSchema: { safeParse: (value: unknown) => { success: boolean } }
    }
    const valid = (remote: unknown) =>
      configSchema.safeParse({
        experimental: {
          turbopackModuleFederation: { remotes: { catalog: remote } },
        },
      }).success

    expect(valid('https://example.com/mf-manifest.json?v=1#hash')).toBe(true)
    expect(
      valid({ manifest: 'https://example.com/mf-manifest.json?v=1#hash' })
    ).toBe(true)
    expect(valid({ external: 'catalog@/remoteEntry.js' })).toBe(true)
    for (const remote of [
      { manifest: 'file:///tmp/manifest.json' },
      { manifest: 'https://user:pass@example.com/mf.json' },
      { manifest: 'https://example.com/entry.js' },
      {
        manifest: 'https://example.com/mf.json',
        external: 'catalog@/entry.js',
      },
      {},
    ]) {
      expect(valid(remote)).toBe(false)
    }
  })

  it('does not publish a producer manifest for a host-only configuration', async () => {
    const response = await next.fetch('/_next/static/mf-manifest.json')
    expect(response.status).toBe(404)
  })

  it('infers a host-only name from the project package and initializes one instance', async () => {
    const browser = await next.browser('/')
    await retry(async () => {
      expect(
        await browser.eval(
          `globalThis.__FEDERATION__?.__INSTANCES__?.filter((instance) => instance.name === 'inferred-federation-host').length`
        )
      ).toBe(1)
    })
  })
})

// The override is set in process.env before a local build; deployed builds cannot use this
// per-test setting. The default runtime package case above still runs in deployment mode.
const describeOverride = !isNextDeploy ? describeTurbopack : describe.skip

describeOverride('enhanced federation runtime implementation override', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    packageJson: { name: 'override-federation-host' },
    dependencies: {
      'custom-runtime': 'npm:@module-federation/runtime-tools@2.9.0',
    },
    skipStart: true,
    skipDeployment: true,
  })

  beforeAll(async () => {
    process.env.MF_RUNTIME_OVERRIDE = 'custom-runtime'
    await next.start()
  })

  afterAll(() => {
    delete process.env.MF_RUNTIME_OVERRIDE
  })

  it('uses the project implementation and loaded-first sharing', async () => {
    const browser = await next.browser('/')
    const result = await browser.eval(`(async () => {
      const instance = globalThis.__FEDERATION__?.__INSTANCES__?.find((item) => item.name === 'override-federation-host');
      if (!instance) return { error: 'missing instance' };
      const first = await instance.loadShare('local-value');
      instance.registerShared({ 'local-value': {
        version: '2.0.0',
        get: () => () => ({ value: 'higher but not loaded' }),
        shareConfig: { requiredVersion: false, singleton: true },
        scope: ['default']
      } });
      const second = await instance.loadShare('local-value');
      return {
        name: instance.name,
        strategy: instance.options.shareStrategy,
        first: first().value,
        second: second().value
      };
    })()`)
    expect(result).toEqual({
      name: 'override-federation-host',
      strategy: 'loaded-first',
      first: 'locally loaded provider',
      second: 'locally loaded provider',
    })
  })
})

// A missing runtime package is an intentionally invalid self-hosted installation and cannot
// produce a deployable fixture. The positive case above still exercises deployed builds.
const describeMissingRuntime = !isNextDeploy ? describeTurbopack : describe.skip

describeMissingRuntime('enhanced federation runtime missing package', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
    packageJson: { name: 'inferred-federation-host' },
    skipStart: true,
    skipDeployment: true,
    // This invalid installation intentionally produces a fatal Turbopack diagnostic.
    allowRustPanics: true,
  })

  it('explains which runtime package must be installed', async () => {
    await next.start().catch(() => undefined)
    if (isNextDev) await next.render('/').catch(() => undefined)
    await retry(async () => {
      expect(next.cliOutput).toContain(
        'Module Federation requires @module-federation/runtime-tools@^2.9.0'
      )
    })
    await next.stop()
    // Check the completed output: the expected fatal diagnostic must not hide a Rust panic.
    expect(next.cliOutput).not.toContain('panicked at')
  })
})

describeOverride('relative enhanced federation runtime implementation', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
    packageJson: { name: 'relative-federation-host' },
    dependencies: {
      '@module-federation/runtime-tools': '2.9.0',
      // A same-name installed package must not win over the selected directory.
      'relative-runtime': 'npm:@module-federation/runtime-tools@2.9.0',
    },
    skipStart: true,
    skipDeployment: true,
    allowRustPanics: true,
  })

  beforeAll(() => {
    process.env.MF_RUNTIME_OVERRIDE = './relative-runtime'
  })
  afterAll(() => {
    delete process.env.MF_RUNTIME_OVERRIDE
  })
  afterEach(async () => {
    await next.stop()
  })

  it('resolves the browser export of the configured directory', async () => {
    await next.start()
    const browser = await next.browser('/')
    await retry(async () => {
      expect(await browser.eval('globalThis.__relativeFederationRuntime')).toBe(
        'browser export'
      )
    })
  })

  it.each([
    ['missing name', /must have a non-empty package.json name/],
    ['unresolvable export', /could not resolve its \.\/runtime export/],
  ])(
    'explains a relative implementation with %s',
    async (invalid, diagnostic) => {
      const manifestPath = 'relative-runtime/package.json'
      const original = await next.readFile(manifestPath)
      const manifest = JSON.parse(original)
      if (invalid === 'missing name') {
        delete manifest.name
      } else {
        manifest.exports['./runtime'] = './not-a-runtime.js'
      }
      await next.patchFile(manifestPath, JSON.stringify(manifest))
      try {
        await next.start().catch(() => undefined)
        if (isNextDev) await next.render('/').catch(() => undefined)
        await retry(async () => expect(next.cliOutput).toMatch(diagnostic))
      } finally {
        await next.stop()
        await next.patchFile(manifestPath, original)
      }
      expect(next.cliOutput).not.toContain('panicked at')
    }
  )
})
