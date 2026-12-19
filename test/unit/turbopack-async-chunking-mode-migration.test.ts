import fs from 'fs'
import os from 'os'
import path from 'path'
import type { NextConfig } from 'next'
import { PHASE_PRODUCTION_BUILD } from 'next/constants'
import { migrateRemovedNestedAsyncChunkingOptions } from 'next/dist/server/config'
import stripAnsi from 'strip-ansi'
// Not imported with `import`: the type declarations of `config-schema` reference the compiled zod
// package, which has no type declarations, and would fail the repository type check.
const { configSchema } = require('next/dist/server/config-schema') as {
  configSchema: { safeParse(value: unknown): { success: boolean } }
}

function migrate(experimental: Record<string, unknown>) {
  const config = { experimental } as NextConfig
  const warnings: string[] = []
  migrateRemovedNestedAsyncChunkingOptions(
    config,
    'next.config.js',
    false,
    (message) => warnings.push(message)
  )
  return { experimental: config.experimental, warnings }
}

describe('turbopack-async-chunking-mode-migration', () => {
  it('maps true to nested and false to flat, with a warning', () => {
    const { experimental, warnings } = migrate({
      turbopackClientSideNestedAsyncChunking: true,
      turbopackServerSideNestedAsyncChunking: false,
    })
    expect(experimental).toEqual({
      turbopackChunking: {
        asyncChunkingMode: 'nested',
        serverAsyncChunkingMode: 'flat',
      },
    })
    expect(warnings).toEqual([
      expect.stringContaining(
        '`experimental.turbopackClientSideNestedAsyncChunking` has been removed. Use `experimental.turbopackChunking.asyncChunkingMode`'
      ),
      expect.stringContaining(
        '`experimental.turbopackServerSideNestedAsyncChunking` has been removed. Use `experimental.turbopackChunking.serverAsyncChunkingMode`'
      ),
    ])
  })

  it('keeps the new option when both are set', () => {
    const { experimental, warnings } = migrate({
      turbopackServerSideNestedAsyncChunking: true,
      turbopackChunking: { serverAsyncChunkingMode: 'single', minChunkSize: 1 },
    })
    expect(experimental).toEqual({
      turbopackChunking: { serverAsyncChunkingMode: 'single', minChunkSize: 1 },
    })
    expect(warnings).toHaveLength(1)
  })

  it('does not warn or change anything without the removed options', () => {
    const { experimental, warnings } = migrate({
      turbopackChunking: { asyncChunkingMode: 'flat' },
    })
    expect(experimental).toEqual({
      turbopackChunking: { asyncChunkingMode: 'flat' },
    })
    expect(warnings).toEqual([])
  })

  it('leaves malformed config to schema validation instead of throwing', () => {
    for (const experimental of [true, null, []]) {
      const config = { experimental } as unknown as NextConfig
      expect(() =>
        migrateRemovedNestedAsyncChunkingOptions(
          config,
          'next.config.js',
          true,
          () => {}
        )
      ).not.toThrow()
      expect(config.experimental).toBe(experimental)
    }

    const { experimental, warnings } = migrate({
      turbopackClientSideNestedAsyncChunking: true,
      turbopackChunking: 1,
    })
    // The invalid `turbopackChunking` is kept for the schema to report, and the removed option is
    // left in place so that its value isn't silently lost.
    expect(experimental).toEqual({
      turbopackClientSideNestedAsyncChunking: true,
      turbopackChunking: 1,
    })
    expect(warnings).toHaveLength(1)
  })

  it('does not warn when silent, but still maps the value', () => {
    const config = {
      experimental: { turbopackClientSideNestedAsyncChunking: false },
    } as NextConfig
    const warnings: string[] = []
    migrateRemovedNestedAsyncChunkingOptions(
      config,
      'next.config.js',
      true,
      (message) => warnings.push(message)
    )
    expect(config.experimental).toEqual({
      turbopackChunking: { asyncChunkingMode: 'flat' },
    })
    expect(warnings).toEqual([])
  })
})

// `loadConfig` loads `next.config.js` with `require` instead of `import()` under jest.
process.env.__NEXT_TEST_MODE = 'jest'

describe('turbopack-async-chunking-mode-migration through loadConfig', () => {
  let loadConfig: typeof import('next/dist/server/config').default
  let warnSpy: jest.SpyInstance
  let dirs: string[] = []

  beforeEach(async () => {
    // Fresh modules for each test: `loadConfig` caches configs, and `warnOnce` deduplicates
    // warnings, both at module level.
    jest.resetModules()
    loadConfig = (await import('next/dist/server/config')).default
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warnSpy.mockRestore()
    for (const dir of dirs) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
    dirs = []
  })

  function projectWithConfig(experimental: Record<string, unknown>) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'async-chunking-'))
    dirs.push(dir)
    fs.writeFileSync(
      path.join(dir, 'next.config.js'),
      `module.exports = ${JSON.stringify({ experimental })}\n`
    )
    return dir
  }

  function warnings(): string[] {
    return warnSpy.mock.calls.map((args) =>
      stripAnsi(args.map((arg: unknown) => String(arg)).join(' '))
    )
  }

  it('maps the removed options from next.config.js before validating it, with a warning', async () => {
    const dir = projectWithConfig({
      turbopackClientSideNestedAsyncChunking: true,
      turbopackServerSideNestedAsyncChunking: false,
    })
    const config = await loadConfig(PHASE_PRODUCTION_BUILD, dir, {
      silent: false,
    })

    expect(config.experimental.turbopackChunking).toMatchObject({
      asyncChunkingMode: 'nested',
      serverAsyncChunkingMode: 'flat',
    })
    expect(config.experimental).not.toHaveProperty(
      'turbopackClientSideNestedAsyncChunking'
    )
    expect(config.experimental).not.toHaveProperty(
      'turbopackServerSideNestedAsyncChunking'
    )
    const logged = warnings()
    expect(logged).toContainEqual(
      expect.stringContaining(
        '`experimental.turbopackClientSideNestedAsyncChunking` has been removed. Use `experimental.turbopackChunking.asyncChunkingMode`'
      )
    )
    expect(logged).toContainEqual(
      expect.stringContaining(
        '`experimental.turbopackServerSideNestedAsyncChunking` has been removed. Use `experimental.turbopackChunking.serverAsyncChunkingMode`'
      )
    )
    // Migrated before schema validation, so the removed keys aren't reported as unrecognized.
    expect(logged).not.toContainEqual(
      expect.stringContaining('Invalid next.config.js options detected')
    )
  })

  it('keeps the new option from next.config.js when both are set', async () => {
    const dir = projectWithConfig({
      turbopackServerSideNestedAsyncChunking: true,
      turbopackChunking: { serverAsyncChunkingMode: 'single' },
    })
    const config = await loadConfig(PHASE_PRODUCTION_BUILD, dir, {
      silent: false,
    })

    expect(config.experimental.turbopackChunking?.serverAsyncChunkingMode).toBe(
      'single'
    )
    expect(config.experimental).not.toHaveProperty(
      'turbopackServerSideNestedAsyncChunking'
    )
    expect(warnings()).toContainEqual(
      expect.stringContaining(
        '`experimental.turbopackServerSideNestedAsyncChunking` has been removed.'
      )
    )
  })

  it('maps the removed options from a custom config', async () => {
    const customConfig = {
      experimental: {
        turbopackClientSideNestedAsyncChunking: false,
        turbopackServerSideNestedAsyncChunking: true,
      },
    }
    const config = await loadConfig(
      PHASE_PRODUCTION_BUILD,
      projectWithConfig({}),
      { customConfig, silent: false }
    )

    expect(config.experimental.turbopackChunking).toMatchObject({
      asyncChunkingMode: 'flat',
      serverAsyncChunkingMode: 'nested',
    })
    expect(warnings()).toContainEqual(
      expect.stringContaining(
        '`experimental.turbopackClientSideNestedAsyncChunking` has been removed.'
      )
    )
    // The caller's object is left unchanged.
    expect(customConfig.experimental).toEqual({
      turbopackClientSideNestedAsyncChunking: false,
      turbopackServerSideNestedAsyncChunking: true,
    })
  })
})

describe('turbopackChunking async chunking mode schema', () => {
  it.each(['nested', 'flat', 'single'])('accepts %s', (mode) => {
    expect(
      configSchema.safeParse({
        experimental: {
          turbopackChunking: {
            asyncChunkingMode: mode,
            serverAsyncChunkingMode: mode,
          },
        },
      }).success
    ).toBe(true)
  })

  it.each(['asyncChunkingMode', 'serverAsyncChunkingMode'])(
    'rejects other values for %s',
    (key) => {
      expect(
        configSchema.safeParse({
          experimental: { turbopackChunking: { [key]: 'all-paths' } },
        }).success
      ).toBe(false)
    }
  )
})
