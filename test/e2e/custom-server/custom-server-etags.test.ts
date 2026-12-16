import { nextTestSetup } from 'e2e-utils'
import { fetchViaRawHttp } from 'next-test-utils'
import {
  describeCustomServer,
  sharedDeps,
  sharedNodeEnv,
} from '../custom-server-test-utils'

describeCustomServer(({ useHttps, tlsOpts }) => {
  // These tests start a custom Next.js server (server.js),
  // which is not supported in deploy mode.
  // @force-gate !deploy
  // @force-gate !dev
  describe('with generateEtags enabled', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      startCommand: 'node server.js',
      serverReadyPattern: /- Local:/,
      env: {
        USE_HTTPS: useHttps,
        GENERATE_ETAGS: 'true',
        NODE_ENV: sharedNodeEnv,
      },
      dependencies: sharedDeps,
      disableAutoSkewProtection: true,
    })

    it('response includes etag header', async () => {
      const response = await fetchViaRawHttp(next.url, '/', tlsOpts)
      expect(response.headers.get('etag')).toBeTruthy()
    })
  })

  // These tests start a custom Next.js server (server.js),
  // which is not supported in deploy mode.
  // @force-gate !deploy
  describe('with generateEtags disabled', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      startCommand: 'node server.js',
      serverReadyPattern: /- Local:/,
      env: {
        USE_HTTPS: useHttps,
        GENERATE_ETAGS: 'false',
        NODE_ENV: sharedNodeEnv,
      },
      dependencies: sharedDeps,
      disableAutoSkewProtection: true,
    })

    it('response does not include etag header', async () => {
      const response = await fetchViaRawHttp(next.url, '/', tlsOpts)
      expect(response.headers.get('etag')).toBeNull()
    })
  })
})
