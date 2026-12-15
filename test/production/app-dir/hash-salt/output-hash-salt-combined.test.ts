import { nextTestSetup } from 'e2e-utils'
import { buildWithSalts } from '../output-hash-salt-test-utils'

describe('outputHashSalt', () => {
  // Uses the fixture's next.config.js which reads OUTPUT_HASH_SALT_CONFIG from env,
  // allowing multiple builds with different config salts from a single next instance.
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  let configOnlyChunks: string[]
  let envOnlyChunks: string[]
  let adapterEnvOnlyChunks: string[]
  let configAndEnvChunks: string[]
  let configAndAdapterEnvChunks: string[]
  let envAndAdapterEnvChunks: string[]

  beforeAll(
    async () => {
      configOnlyChunks = await buildWithSalts(next, {
        configSalt: 'config-salt',
      })
      envOnlyChunks = await buildWithSalts(next, { envSalt: 'env-salt' })
      adapterEnvOnlyChunks = await buildWithSalts(next, {
        adapterSalt: 'adapter-salt',
      })
      configAndEnvChunks = await buildWithSalts(next, {
        configSalt: 'config-salt',
        envSalt: 'env-salt',
      })
      configAndAdapterEnvChunks = await buildWithSalts(next, {
        configSalt: 'config-salt',
        adapterSalt: 'adapter-salt',
      })
      envAndAdapterEnvChunks = await buildWithSalts(next, {
        envSalt: 'env-salt',
        adapterSalt: 'adapter-salt',
      })
    },
    5 * 60 * 1000
  )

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
})
