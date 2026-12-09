import { nextTestSetup } from 'e2e-utils'
import { buildWithSalts } from '../output-hash-salt-test-utils'

describe('outputHashSalt', () => {
  // Uses the fixture's next.config.js which reads OUTPUT_HASH_SALT_CONFIG from env,
  // allowing multiple builds with different config salts from a single next instance.
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  let noSaltChunks: string[]
  let configOnlyChunks: string[]
  let experimentalAdapterChunks: string[]

  beforeAll(
    async () => {
      noSaltChunks = await buildWithSalts(next, {})
      configOnlyChunks = await buildWithSalts(next, {
        configSalt: 'config-salt',
      })
      experimentalAdapterChunks = await buildWithSalts(next, {
        experimentalAdapterSalt: 'experimental-adapter-salt',
      })
    },
    5 * 60 * 1000
  )

  it('config salt changes filenames compared to no salt', () => {
    expect(configOnlyChunks).not.toEqual(noSaltChunks)
  })

  it('adapter experimental config salt changes filenames compared to no salt', () => {
    expect(experimentalAdapterChunks).not.toEqual(noSaltChunks)
  })
})
