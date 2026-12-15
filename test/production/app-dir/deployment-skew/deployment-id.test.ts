import { findPort } from 'next-test-utils'
import {
  build,
  start,
} from '../../../e2e/app-dir/segment-cache/deployment-skew/servers.mjs'
import { setupDeploymentSkew, runTests } from './setup'

describe('segment cache (deployment skew)', () => {
  const { next } = setupDeploymentSkew()
  let cleanup: () => Promise<void>
  let port: number

  describe('with NEXT_DEPLOYMENT_ID', () => {
    beforeAll(async () => {
      build('DEPLOYMENT_ID', next.testDir)
      const proxyPort = (port = await findPort())
      const nextPort1 = await findPort()
      const nextPort2 = await findPort()
      cleanup = await start(
        proxyPort,
        nextPort1,
        nextPort2,
        'DEPLOYMENT_ID',
        next.testDir
      )
    })

    afterAll(async () => {
      await cleanup()
    })

    runTests(next, 'DEPLOYMENT_ID', () => port)
  })
})
