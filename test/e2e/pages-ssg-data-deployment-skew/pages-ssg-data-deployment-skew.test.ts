import http from 'http'
import httpProxy from 'http-proxy'
import type { ChildProcess } from 'child_process'
import { findPort, killApp } from 'next-test-utils'
import { isNextDeploy, isNextDev, nextTestSetup } from 'e2e-utils'
import {
  launchChildServer,
  runTests,
} from '../pages-ssg-data-deployment-skew-test-utils'

describe('pages ssg data deployment skew - hard navigate when a new deployment occurs', () => {
  if (process.platform === 'win32') {
    it('should skip this suite on Windows', () => {})
    return
  }

  if (isNextDev) {
    describe('development mode', () => {
      const { next } = nextTestSetup({
        files: __dirname,
        skipStart: true,
      })

      let proxyPort: number
      let should404Data = false
      let proxyServer: http.Server
      let devChild: ChildProcess | undefined
      let devExit: Promise<any> | undefined

      beforeAll(async () => {
        const appPort = await findPort()
        const { child, exit } = await launchChildServer(next, [
          'dev',
          '-p',
          String(appPort),
        ])
        devChild = child
        devExit = exit

        const proxy = httpProxy.createProxyServer({
          target: `http://localhost:${appPort}`,
        })
        proxyPort = await findPort()

        proxyServer = http.createServer((req, res) => {
          req.on('error', (e) => {
            require('console').error(e)
          })
          res.on('error', (e) => {
            require('console').error(e)
          })
          if (should404Data && req.url!.match(/\/_next\/data/)) {
            res.statusCode = 404
            return res.end('not found')
          }
          proxy.web(req, res)
        })

        await new Promise<void>((resolve) => {
          proxyServer.listen(proxyPort, () => resolve())
        })
      })
      afterAll(async () => {
        if (devChild) {
          await killApp(devChild).catch(() => {})
        }
        await devExit?.catch(() => {})
        proxyServer.close()
      })

      runTests(
        next,
        () => proxyPort,
        (v) => {
          should404Data = v
        }
      )
    })
  }

  describe('header with deployment id', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      env: {
        // rely on skew protection when deployed
        NEXT_DEPLOYMENT_ID: isNextDeploy ? undefined : 'test-deployment-id',
      },
    })

    // Deployment skew is hard to properly e2e deploy test, so this just checks for the header.
    it('header is set on data routes', async () => {
      for (const route of ['/gsp', '/gssp']) {
        await next.fetch(route)
        let res = await next.fetch(`/_next/data/${next.buildId}${route}.json`)

        expect(res.status).toBe(200)
        expect(res.headers.get('content-type')).toStartWith('application/json')
        expect(res.headers.get('x-nextjs-deployment-id')).toBeTruthy()
      }
    })
  })
})
