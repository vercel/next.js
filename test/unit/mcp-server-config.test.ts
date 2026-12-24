import path from 'path'
import loadConfig from 'next/dist/server/config'
import type { NextConfigComplete } from 'next/dist/server/config-shared'
import { PHASE_PRODUCTION_SERVER } from 'next/constants'

// `loadConfig` caches its result keyed on `dir` + a boolean "hasCustomConfig".
// Each test uses a unique subdirectory so the cache doesn't bleed between
// cases.
function uniqueDir(tag: string) {
  return path.join(__dirname, `__mcp_server_config_${tag}__`)
}

async function load(tag: string, customConfig: object) {
  return (await loadConfig(PHASE_PRODUCTION_SERVER, uniqueDir(tag), {
    customConfig,
    silent: true,
  })) as NextConfigComplete
}

describe('mcpServer config option', () => {
  it('is enabled by default', async () => {
    const config = await load('default', {})
    expect(config.mcpServer).toBe(true)
    expect(config.experimental.mcpServer).toBe(true)
  })

  it('can be disabled with the top-level option', async () => {
    const config = await load('top-level', { mcpServer: false })
    expect(config.mcpServer).toBe(false)
    expect(config.experimental.mcpServer).toBe(false)
  })

  it('still accepts experimental.mcpServer', async () => {
    const config = await load('experimental', {
      experimental: { mcpServer: false },
    })
    expect(config.mcpServer).toBe(false)
    expect(config.experimental.mcpServer).toBe(false)
  })

  it('preserves explicit false when __NEXT_EXPERIMENTAL_MCP_SERVER=true', async () => {
    const prev = process.env.__NEXT_EXPERIMENTAL_MCP_SERVER
    process.env.__NEXT_EXPERIMENTAL_MCP_SERVER = 'true'
    try {
      const topLevel = await load('env-top-level-false', { mcpServer: false })
      expect(topLevel.mcpServer).toBe(false)
      expect(topLevel.experimental.mcpServer).toBe(false)

      const legacy = await load('env-experimental-false', {
        experimental: { mcpServer: false },
      })
      expect(legacy.mcpServer).toBe(false)
      expect(legacy.experimental.mcpServer).toBe(false)
    } finally {
      if (prev === undefined) {
        delete process.env.__NEXT_EXPERIMENTAL_MCP_SERVER
      } else {
        process.env.__NEXT_EXPERIMENTAL_MCP_SERVER = prev
      }
    }
  })
})
