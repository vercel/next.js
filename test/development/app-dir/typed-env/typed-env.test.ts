import { outdent } from 'outdent'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('typed-env', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  async function expectEnvTypes(dotEnvKey: string) {
    await retry(async () => {
      const envDTS = await next.readFile(`${next.distDir}/types/env.d.ts`)
      // since NODE_ENV is development, env types will
      // not include production-specific env
      expect(envDTS).not.toContain('FROM_ENV_PROD')
      expect(envDTS).not.toContain('FROM_ENV_PROD_LOCAL')

      expect(envDTS).toEqual(
        outdent`
        // Type definitions for Next.js environment variables
        declare global {
          namespace NodeJS {
            interface ProcessEnv {
              /** Loaded from \`.env.development.local\` */
              FROM_ENV_DEV_LOCAL?: string
              /** Loaded from \`.env.local\` */
              FROM_ENV_LOCAL?: string
              /** Loaded from \`.env.development\` */
              FROM_ENV_DEV?: string
              /** Loaded from \`.env\` */
              ${dotEnvKey}?: string
              /** Loaded from \`next.config.js\` */
              FROM_NEXT_CONFIG?: string
            }
          }
        }
        export {}
      `.trim()
      )
    })
  }

  it('should have env types from next config', async () => {
    await expectEnvTypes('FROM_ENV')
  })

  it('should rewrite env types if .env is modified', async () => {
    await expectEnvTypes('FROM_ENV')

    await next.patchFile('.env', 'MODIFIED_ENV="MODIFIED_ENV"', async () => {
      await expectEnvTypes('MODIFIED_ENV')
    })
  })

  // TODO: test for deleting .env & updating env.d.ts
})
