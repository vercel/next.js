import {
  getStandaloneConfig,
  STANDALONE_CONFIG_ENV_FLAG,
} from './standalone-config'

const STANDALONE_CONFIG_KEY = Symbol.for('next.standalone.config')
const holder = globalThis as Record<symbol, unknown>

describe('getStandaloneConfig', () => {
  const originalEnv = process.env.__NEXT_PRIVATE_STANDALONE_CONFIG

  afterEach(() => {
    delete holder[STANDALONE_CONFIG_KEY]
    if (originalEnv === undefined) {
      delete process.env.__NEXT_PRIVATE_STANDALONE_CONFIG
    } else {
      process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = originalEnv
    }
  })

  it('returns undefined outside a standalone server', () => {
    delete process.env.__NEXT_PRIVATE_STANDALONE_CONFIG
    expect(getStandaloneConfig()).toBeUndefined()
  })

  it('returns undefined when only the flag is set', () => {
    process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = STANDALONE_CONFIG_ENV_FLAG
    expect(getStandaloneConfig()).toBeUndefined()
  })

  it('returns a copy of the config that server.js stored', () => {
    const config = { distDir: './.next', images: { unoptimized: true } }
    holder[STANDALONE_CONFIG_KEY] = config
    process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = STANDALONE_CONFIG_ENV_FLAG

    const result = getStandaloneConfig() as typeof config
    expect(result).toEqual(config)
    expect(result).not.toBe(config)
    expect(result!.images).not.toBe(config.images)
  })

  it('moves a serialized config out of the environment', () => {
    const config = { distDir: './.next', env: { BIG: 'x'.repeat(1000) } }
    process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(config)

    expect(getStandaloneConfig()).toEqual(config)
    expect(process.env.__NEXT_PRIVATE_STANDALONE_CONFIG).toBe(
      STANDALONE_CONFIG_ENV_FLAG
    )
    // Later reads come from this process, not the environment.
    expect(getStandaloneConfig()).toEqual(config)
  })
})
