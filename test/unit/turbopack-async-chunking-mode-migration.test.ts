import type { NextConfig } from 'next'
import { migrateRemovedNestedAsyncChunkingOptions } from 'next/dist/server/config'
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
