import { nextTestSetup } from 'e2e-utils'
import { buildWithSalts } from '../output-hash-salt-test-utils'

describe('outputHashSalt', () => {
  // Uses the fixture's next.config.js which reads OUTPUT_HASH_SALT_CONFIG from env,
  // allowing multiple builds with different config salts from a single next instance.
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  it(
    'config-and-env salt differs',
    async () => {
      const config = { configSalt: 'config-salt' }
      const env = { envSalt: 'env-salt' }
      const configOnlyChunks = await buildWithSalts(next, config)
      const envOnlyChunks = await buildWithSalts(next, env)
      const combinedChunks = await buildWithSalts(next, { ...config, ...env })

      expect(combinedChunks).not.toEqual(configOnlyChunks)
      expect(combinedChunks).not.toEqual(envOnlyChunks)
    },
    5 * 60 * 1000
  )
})
