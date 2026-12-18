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
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      __NEXT_EXPERIMENTAL_MCP_SERVER: 'true',
    })
    try {
      const config = await load('top-level', { mcpServer: false })
      expect(config.mcpServer).toBe(false)
      expect(config.experimental.mcpServer).toBe(false)
    } finally {
      env.restore()
    }
  })

  it('still accepts experimental.mcpServer', async () => {
    const config = await load('experimental', {
      experimental: { mcpServer: false },
    })
    expect(config.mcpServer).toBe(false)
    expect(config.experimental.mcpServer).toBe(false)
  })

  it.each([true, false])(
    'uses the top-level option when both are set (mcpServer: %s)',
    async (enabled) => {
      const config = await load(`both-${enabled}`, {
        mcpServer: enabled,
        experimental: { mcpServer: !enabled },
      })
      expect(config.mcpServer).toBe(enabled)
      expect(config.experimental.mcpServer).toBe(enabled)
    }
  )
})
