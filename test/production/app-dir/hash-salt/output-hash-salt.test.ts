import { nextTestSetup } from 'e2e-utils'
import { listClientChunks } from 'next-test-utils'
import { join } from 'path'

describe('outputHashSalt', () => {
  // Uses the fixture's next.config.js which reads OUTPUT_HASH_SALT_CONFIG from env,
  // allowing multiple builds with different config salts from a single next instance.
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  async function buildWithSalts(opts: {
    configSalt?: string
    envSalt?: string
    experimentalAdapterSalt?: string
    adapterSalt?: string
  }) {
    const env: Record<string, string> = {}
    if (opts.configSalt) env.OUTPUT_HASH_SALT_CONFIG = opts.configSalt
    if (opts.envSalt) env.NEXT_HASH_SALT = opts.envSalt
    if (opts.experimentalAdapterSalt)
      env.EXPERIMENTAL_OUTPUT_HASH_SALT_CONFIG = opts.experimentalAdapterSalt
    if (opts.adapterSalt) env.ADAPTER_HASH_SALT = opts.adapterSalt
    await next.clean()
    await next.build({ env })
    const chunks = (
      await listClientChunks(join(next.testDir, next.distDir))
    ).filter((f) => f.includes('/chunks/') && f.endsWith('.js'))
    return chunks.sort()
  }

  let noSaltChunks: string[]
  let configOnlyChunks: string[]
  let experimentalAdapterChunks: string[]
  let envOnlyChunks: string[]
  let adapterEnvOnlyChunks: string[]
  let configAndEnvChunks: string[]
  let configAndAdapterEnvChunks: string[]
  let envAndAdapterEnvChunks: string[]

  beforeAll(
    async () => {
      noSaltChunks = await buildWithSalts({})
      configOnlyChunks = await buildWithSalts({ configSalt: 'config-salt' })
      experimentalAdapterChunks = await buildWithSalts({
        experimentalAdapterSalt: 'experimental-adapter-salt',
      })
      envOnlyChunks = await buildWithSalts({ envSalt: 'env-salt' })
      adapterEnvOnlyChunks = await buildWithSalts({
        adapterSalt: 'adapter-salt',
      })
      configAndEnvChunks = await buildWithSalts({
        configSalt: 'config-salt',
        envSalt: 'env-salt',
      })
      configAndAdapterEnvChunks = await buildWithSalts({
        configSalt: 'config-salt',
        adapterSalt: 'adapter-salt',
      })
      envAndAdapterEnvChunks = await buildWithSalts({
        envSalt: 'env-salt',
        adapterSalt: 'adapter-salt',
      })
    },
    5 * 60 * 1000
  )

  it('config salt changes filenames compared to no salt', () => {
    expect(configOnlyChunks).not.toEqual(noSaltChunks)
  })

  it('config-and-env salt differs', () => {
    expect(configAndEnvChunks).not.toEqual(envOnlyChunks)
    expect(configAndEnvChunks).not.toEqual(configOnlyChunks)
  })

  it('config-and-adapter-env salt differs', () => {
    expect(configAndAdapterEnvChunks).not.toEqual(configOnlyChunks)
    expect(configAndAdapterEnvChunks).not.toEqual(adapterEnvOnlyChunks)
  })

  it('env-and-adapter-env salt differs', () => {
    expect(envAndAdapterEnvChunks).not.toEqual(envOnlyChunks)
    expect(envAndAdapterEnvChunks).not.toEqual(adapterEnvOnlyChunks)
  })

  it('adapter experimental config salt changes filenames compared to no salt', () => {
    expect(experimentalAdapterChunks).not.toEqual(noSaltChunks)
  })
})
