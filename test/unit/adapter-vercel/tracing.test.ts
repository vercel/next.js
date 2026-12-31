import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PHASE_PRODUCTION_BUILD } from 'next/constants'
import adapter from '../../../packages/adapter-vercel/src/index'
import {
  defaultTracingWasInjected,
  injectDefaultTracing,
} from '../../../packages/adapter-vercel/src/tracing'

const stubbedEnvs = new Map<string, string | undefined>()

function stubEnv(key: string, value: string | undefined) {
  if (!stubbedEnvs.has(key)) {
    stubbedEnvs.set(key, process.env[key])
  }
  if (value === undefined) {
    delete process.env[key]
  } else {
    process.env[key] = value
  }
}

function unstubAllEnvs() {
  for (const [key, original] of stubbedEnvs) {
    if (original === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = original
    }
  }
  stubbedEnvs.clear()
}

const INJECT_ENTRY =
  './.vercel/otel/node_modules/@vercel/default-tracing/instrumentation.mjs'

type TracingConfig = {
  pageExtensions: string[]
  outputFileTracingRoot?: string
  instrumentationInject?: string[]
}

describe('injectDefaultTracing', () => {
  const dirs: string[] = []

  afterEach(async () => {
    unstubAllEnvs()
    await Promise.all(
      dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))
    )
  })

  async function tempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
    dirs.push(dir)
    return dir
  }

  async function writePackage(
    dir: string,
    name: string,
    version: string
  ): Promise<void> {
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({ name, version, main: 'index.js' })
    )
    await fs.writeFile(path.join(dir, 'index.js'), 'module.exports = {}\n')
  }

  function otelRoot(projectDir: string): string {
    return path.join(projectDir, '.vercel', 'otel')
  }

  // Lays out .vercel/otel/ and names the entry the way the Vercel builder
  // prepares them before `next build`.
  async function prepareTree(projectDir: string): Promise<void> {
    stubEnv('VERCEL_DEFAULT_NEXT_TRACING_ENTRY', INJECT_ENTRY)
    const modules = path.join(otelRoot(projectDir), 'node_modules')
    await writePackage(
      path.join(modules, '@vercel', 'otel'),
      '@vercel/otel',
      '2.2.0'
    )
    await writePackage(
      path.join(modules, '@opentelemetry', 'api-logs'),
      '@opentelemetry/api-logs',
      '0.218.0'
    )
    await writePackage(
      path.join(modules, '@opentelemetry', 'api'),
      '@opentelemetry/api',
      '1.9.0'
    )
    await fs.mkdir(path.dirname(path.join(projectDir, INJECT_ENTRY)), {
      recursive: true,
    })
    await fs.writeFile(
      path.join(projectDir, INJECT_ENTRY),
      'export async function register() {}\n'
    )
  }

  async function readyProject(): Promise<string> {
    const projectDir = await tempDir('adapter-tracing-app-')
    await prepareTree(projectDir)
    return projectDir
  }

  function config(): TracingConfig {
    return { pageExtensions: ['ts', 'tsx', 'js', 'jsx'] }
  }

  async function inject(
    projectDir: string,
    tracingConfig: TracingConfig = config()
  ): Promise<TracingConfig> {
    tracingConfig.outputFileTracingRoot ??= projectDir
    await injectDefaultTracing(
      tracingConfig as Required<Pick<TracingConfig, 'outputFileTracingRoot'>> &
        TracingConfig,
      projectDir
    )
    return tracingConfig
  }

  // Runs the adapter's real modifyConfig.
  async function modifyConfig(
    projectDir: string,
    phase: Parameters<
      NonNullable<typeof adapter.modifyConfig>
    >[1]['phase'] = PHASE_PRODUCTION_BUILD
  ): Promise<TracingConfig> {
    const nextConfig = {
      ...config(),
      outputFileTracingRoot: projectDir,
      experimental: {},
    }
    await adapter.modifyConfig?.(
      nextConfig as unknown as Parameters<
        NonNullable<typeof adapter.modifyConfig>
      >[0],
      { phase, projectDir, nextVersion: '16.5.0' }
    )
    return nextConfig
  }

  it('injects the prepared wrapper once', async () => {
    const projectDir = await readyProject()

    const tracingConfig = await inject(projectDir)

    expect(tracingConfig.instrumentationInject).toEqual([INJECT_ENTRY])
  })

  it('does not change the prepared tree', async () => {
    const projectDir = await readyProject()
    const modules = path.join(otelRoot(projectDir), 'node_modules')
    const wrapper = path.join(projectDir, INJECT_ENTRY)
    const before = await fs.readFile(wrapper, 'utf8')

    await inject(projectDir)

    expect(await fs.readFile(wrapper, 'utf8')).toBe(before)
    expect(await fs.readdir(otelRoot(projectDir))).toEqual(['node_modules'])
    expect((await fs.readdir(modules)).sort()).toEqual([
      '@opentelemetry',
      '@vercel',
    ])
    expect((await fs.readdir(path.join(modules, '@vercel'))).sort()).toEqual([
      'default-tracing',
      'otel',
    ])
  })

  it('does not inject when the prepared wrapper is gone', async () => {
    const projectDir = await readyProject()
    await fs.rm(otelRoot(projectDir), { recursive: true })

    const tracingConfig = await inject(projectDir)

    expect(tracingConfig.instrumentationInject).toBeUndefined()
  })

  // A build command can write or restore the wrapper after the builder's
  // cleanup, for example from a monorepo task cache.
  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['an entry for a missing file', './.vercel/otel/instrumentation.mjs'],
    ['outside .vercel/otel', './lib/instrumentation.mjs'],
    ['escaping .vercel/otel', './.vercel/otel/../../lib/instrumentation.mjs'],
  ])(
    'does not inject a wrapper the builder did not name when the entry is %s',
    async (label, entry) => {
      const projectDir = await readyProject()
      // Only the entry's location should stop these, not a missing file.
      if (entry && label !== 'an entry for a missing file') {
        await fs.mkdir(path.dirname(path.join(projectDir, entry)), {
          recursive: true,
        })
        await fs.writeFile(
          path.join(projectDir, entry),
          'export async function register() {}\n'
        )
      }
      stubEnv('VERCEL_DEFAULT_NEXT_TRACING_ENTRY', entry)

      const tracingConfig = await inject(projectDir)
      const viaModifyConfig = await modifyConfig(projectDir)

      expect(tracingConfig.instrumentationInject).toBeUndefined()
      expect(viaModifyConfig.instrumentationInject).toBeUndefined()
    }
  )

  it('injects whatever entry the builder names under .vercel/otel', async () => {
    const projectDir = await readyProject()
    const entry = './.vercel/otel/node_modules/@vercel/other/wrapper.mjs'
    await fs.mkdir(path.dirname(path.join(projectDir, entry)), {
      recursive: true,
    })
    await fs.writeFile(
      path.join(projectDir, entry),
      'export async function register() {}\n'
    )
    stubEnv('VERCEL_DEFAULT_NEXT_TRACING_ENTRY', entry)

    const tracingConfig = await inject(projectDir)

    expect(tracingConfig.instrumentationInject).toEqual([entry])
  })

  it('does not inject when the project has an instrumentation file', async () => {
    const projectDir = await readyProject()
    await fs.writeFile(
      path.join(projectDir, 'instrumentation.ts'),
      'export function register() {}\n'
    )

    const tracingConfig = await inject(projectDir)

    expect(tracingConfig.instrumentationInject).toBeUndefined()
  })

  it('does not inject when a parent folder inside the tracing root has an instrumentation file', async () => {
    const root = await tempDir('adapter-tracing-root-')
    const app = path.join(root, 'apps', 'web')
    await prepareTree(app)
    await fs.writeFile(
      path.join(root, 'instrumentation.ts'),
      'export function register() {}\n'
    )

    const tracingConfig = await inject(app, {
      ...config(),
      outputFileTracingRoot: root,
    })

    expect(tracingConfig.instrumentationInject).toBeUndefined()
  })

  it('ignores an instrumentation file above the tracing root', async () => {
    const root = await tempDir('adapter-tracing-root-')
    const app = path.join(root, 'apps', 'web')
    await prepareTree(app)
    await fs.writeFile(
      path.join(root, 'instrumentation.ts'),
      'export function register() {}\n'
    )

    const tracingConfig = await inject(app, {
      ...config(),
      outputFileTracingRoot: app,
    })

    expect(tracingConfig.instrumentationInject).toEqual([INJECT_ENTRY])
  })

  it('does not inject when src/ has an instrumentation file', async () => {
    const projectDir = await readyProject()
    await fs.mkdir(path.join(projectDir, 'src'))
    await fs.writeFile(
      path.join(projectDir, 'src', 'instrumentation.js'),
      'export function register() {}\n'
    )

    const tracingConfig = await inject(projectDir)

    expect(tracingConfig.instrumentationInject).toBeUndefined()
  })

  // The builder only names the entry when the deployment enables default
  // tracing, so the adapter doesn't read the flag itself.
  it('injects through modifyConfig whenever the builder prepared the tree', async () => {
    const projectDir = await readyProject()
    stubEnv('VERCEL_DEFAULT_TRACING_ENABLED', undefined)

    const tracingConfig = await modifyConfig(projectDir)

    expect(tracingConfig.instrumentationInject).toEqual([INJECT_ENTRY])
  })

  it('does not inject outside the production build', async () => {
    const projectDir = await readyProject()

    const tracingConfig = await modifyConfig(
      projectDir,
      'phase-development-server'
    )

    expect(tracingConfig.instrumentationInject).toBeUndefined()
  })

  it('does not inject when instrumentationInject already has other entries', async () => {
    const projectDir = await readyProject()
    const tracingConfig = config()
    tracingConfig.instrumentationInject = ['./custom.js']

    await inject(projectDir, tracingConfig)

    expect(tracingConfig.instrumentationInject).toEqual(['./custom.js'])
  })

  it('injects once when the entry is already there', async () => {
    const projectDir = await readyProject()
    const tracingConfig = config()
    tracingConfig.instrumentationInject = [INJECT_ENTRY]

    await inject(projectDir, tracingConfig)

    expect(tracingConfig.instrumentationInject).toEqual([INJECT_ENTRY])
  })

  it('does not add a second entry when called again', async () => {
    const projectDir = await readyProject()
    const tracingConfig = await inject(projectDir)
    await inject(projectDir, tracingConfig)

    expect(tracingConfig.instrumentationInject).toEqual([INJECT_ENTRY])
  })

  it('does not log a skip unless builder debug is on', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {})
    const info = jest.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const projectDir = await readyProject()
      await fs.writeFile(
        path.join(projectDir, 'instrumentation.ts'),
        'export function register() {}\n'
      )

      stubEnv('VERCEL_BUILDER_DEBUG', undefined)
      await inject(projectDir)
      expect([...log.mock.calls, ...info.mock.calls].flat()).not.toContain(
        'Skipping Vercel tracing inject: project has an instrumentation file'
      )

      stubEnv('VERCEL_BUILDER_DEBUG', '1')
      await inject(projectDir)
      expect(log).toHaveBeenCalledWith(
        'Skipping Vercel tracing inject: project has an instrumentation file'
      )
    } finally {
      log.mockRestore()
      info.mockRestore()
    }
  })
})

describe('defaultTracingWasInjected', () => {
  beforeEach(() => {
    stubEnv('VERCEL_DEFAULT_NEXT_TRACING_ENTRY', INJECT_ENTRY)
  })

  afterEach(() => {
    unstubAllEnvs()
  })

  it('is true when the config has the prepared entry', () => {
    expect(
      defaultTracingWasInjected({ instrumentationInject: [INJECT_ENTRY] })
    ).toBe(true)
  })

  // The builder names the entry before `next build`, so it is set even when
  // the adapter skips, for example for a project with its own instrumentation.
  it('is false when the adapter did not add the entry', () => {
    expect(defaultTracingWasInjected({ instrumentationInject: [] })).toBe(false)
    expect(defaultTracingWasInjected({})).toBe(false)
  })

  it('is false when the builder named no entry', () => {
    stubEnv('VERCEL_DEFAULT_NEXT_TRACING_ENTRY', '')
    expect(
      defaultTracingWasInjected({ instrumentationInject: [INJECT_ENTRY] })
    ).toBe(false)
  })
})
