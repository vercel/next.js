import http from 'http'
import { join } from 'path'
import { findPort } from 'next-test-utils'
import { nextTestSetup, isNextDev, type NextInstance } from 'e2e-utils'

type BrowserOptions = Parameters<NextInstance['browser']>[1]

export function setupI18nFixture() {
  const { next } = nextTestSetup({
    files: join(__dirname, 'i18n-support'),
    skipStart: true,
  })

  const ctx = {
    basePath: '',
    isDev: isNextDev,
    browser: (pathname: string, options?: BrowserOptions) =>
      next.browser(pathname, options),
    appDir: '',
    appPort: '',
    buildId: 'development',
    buildPagesDir: '',
  }

  let externalServer: http.Server

  beforeAll(async () => {
    const externalPort = await findPort()
    externalServer = http.createServer((req, res) => {
      res.statusCode = 200
      res.end(JSON.stringify({ url: req.url, external: true }))
    })
    await new Promise<void>((resolve, reject) => {
      externalServer.listen(externalPort, (err?: Error) =>
        err ? reject(err) : resolve()
      )
    })

    await next.patchFile('next.config.js', (content) =>
      content.replace(/__EXTERNAL_PORT__/g, String(externalPort))
    )
  })

  afterAll(() => {
    externalServer?.close()
  })

  async function start() {
    await next.start()

    ctx.appDir = next.testDir
    ctx.appPort = new URL(next.url).port
    if (!isNextDev) {
      ctx.buildId = (await next.readFile('.next/BUILD_ID')).trim()
      ctx.buildPagesDir = join(next.testDir, '.next/server/pages')
    }
  }

  return { next, ctx, start }
}
