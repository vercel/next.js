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
    'env-and-adapter-env salt differs',
    async () => {
      const env = { envSalt: 'env-salt' }
      const adapter = { adapterSalt: 'adapter-salt' }
      const envOnlyChunks = await buildWithSalts(next, env)
      const adapterOnlyChunks = await buildWithSalts(next, adapter)
      const combinedChunks = await buildWithSalts(next, { ...env, ...adapter })

      expect(combinedChunks).not.toEqual(envOnlyChunks)
      expect(combinedChunks).not.toEqual(adapterOnlyChunks)
    },
    5 * 60 * 1000
  )
})
