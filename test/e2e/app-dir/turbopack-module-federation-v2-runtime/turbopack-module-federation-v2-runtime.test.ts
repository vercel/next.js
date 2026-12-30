import { isNextDeploy, nextTestSetup, type NextInstance } from 'e2e-utils'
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

describeOverride(
  'enhanced federation producer without shares or remotes',
  () => {
    const { next } = nextTestSetup({
      files: __dirname,
      dependencies: { '@module-federation/runtime-tools': '2.9.0' },
      skipStart: true,
      // Consumers request the container directly, without the host's deployment ID.
      disableAutoSkewProtection: true,
    })

    it('initializes the enhanced runtime and serves its container', async () => {
      await next.patchFile(
        'next.config.ts',
        `export default {
        experimental: {
          turbopackModuleFederation: {
            name: 'exposesOnly',
            exposes: { './local-value': './app/local-value.js' },
          },
        },
      }`
      )
      await next.start()
      const browser = await next.browser('/')
      await retry(async () => {
        expect(
          await browser.eval(
            `globalThis.__FEDERATION__?.__INSTANCES__?.some((item) => item.name === 'exposesOnly')`
          )
        ).toBe(true)
      })
      const exposed = await browser.eval(`(async () => {
      await new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = '/_next/static/exposesOnly.js';
        script.onload = resolve;
        script.onerror = reject;
        document.head.appendChild(script);
      });
      const container = globalThis.exposesOnly;
      await container.init({});
      const factory = await container.get('./local-value');
      const exposed = factory();
      return { keys: Object.keys(exposed), value: exposed.value ?? null };
    })()`)
      expect(exposed).toEqual({
        keys: ['value'],
        value: 'locally loaded provider',
      })
    })
  }
)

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

async function expectRuntimeConfigError(
  next: NextInstance,
  isNextDev: boolean,
  diagnostic: RegExp
) {
  function checkOutput(output: string) {
    expect(output).toContain(
      'Invalid experimental.turbopackModuleFederation configuration'
    )
    expect(output).toMatch(diagnostic)
    expect(output).not.toMatch(
      /TurbopackInternalError|An unexpected Turbopack error|panicked at/
    )
  }

  if (isNextDev) {
    await next.start()
    try {
      await next.fetch('/')
      await retry(() => checkOutput(next.cliOutput))
    } finally {
      await next.stop()
    }
    checkOutput(next.cliOutput)
  } else {
    const build = await next.build()
    expect(build.exitCode).not.toBe(0)
    checkOutput(build.cliOutput)
  }
}

// A missing runtime package is an intentionally invalid self-hosted installation and cannot
// produce a deployable fixture. The positive case above still exercises deployed builds.
const describeMissingRuntime = !isNextDeploy ? describeTurbopack : describe.skip

describeMissingRuntime('enhanced federation runtime missing package', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
    packageJson: { name: 'inferred-federation-host' },
    skipStart: true,
    skipDeployment: true,
  })

  it('explains which runtime package must be installed', async () => {
    await expectRuntimeConfigError(
      next,
      isNextDev,
      /Module Federation requires @module-federation\/runtime-tools@\^2\.9\.0/
    )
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
        await expectRuntimeConfigError(next, isNextDev, diagnostic)
      } finally {
        await next.patchFile(manifestPath, original)
      }
    }
  )
})
