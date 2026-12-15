import { findPort } from 'next-test-utils'
import { build, start } from './servers.mjs'
import { setupDeploymentSkew, runTests } from '../deployment-skew-helpers'

// Simulates deployment skew across two local production builds behind a local
// HTTP proxy; deploy mode covers single-deployment headers in deployment-skew.test.ts.
// @force-gate start
describe('segment cache (deployment skew)', () => {
  const { next } = setupDeploymentSkew(__dirname)
  let cleanup: () => Promise<void>
  let port: number

  describe('with BUILD_ID', () => {
    beforeAll(async () => {
      build('BUILD_ID', next.testDir)
      const proxyPort = (port = await findPort())
      const nextPort1 = await findPort()
      const nextPort2 = await findPort()
      cleanup = await start(
        proxyPort,
        nextPort1,
        nextPort2,
        'BUILD_ID',
        next.testDir
      )
    })

    afterAll(async () => {
      await cleanup()
    })

    runTests(next, 'BUILD_ID', () => port)
  })
})
