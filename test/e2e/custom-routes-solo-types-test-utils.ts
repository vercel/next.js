import http from 'http'
import { nextTestSetup } from 'e2e-utils'
import { findPort } from 'next-test-utils'

export function setupCustomRoutesSoloTypes(files: string) {
  const { next } = nextTestSetup({
    files,
    skipStart: true,
    disableAutoSkewProtection: true,
  })

  let externalServer: http.Server
  let externalServerPort: number

  beforeAll(async () => {
    externalServerPort = await findPort()
    externalServer = http.createServer((req, res) => {
      res.end('external')
    })
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        reject(error)
      }
      externalServer.once('error', onError)
      externalServer.listen(externalServerPort, () => {
        externalServer.off('error', onError)
        resolve()
      })
    })

    await next.patchFile('next.config.js', (content) =>
      content.replace(/__EXTERNAL_PORT__/g, String(externalServerPort))
    )
  })

  afterAll(() => {
    externalServer.close()
  })

  return next
}
