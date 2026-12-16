import http from 'http'
import { join } from 'path'
import { findPort } from 'next-test-utils'
import { FileRef, isNextDev, nextTestSetup, type NextInstance } from 'e2e-utils'

type BrowserOptions = Parameters<NextInstance['browser']>[1]

export function setupI18nBasePathFixture() {
  const { next } = nextTestSetup({
    files: {
      'next.config.js': new FileRef(join(__dirname, 'next.config.js')),
      pages: new FileRef(join(__dirname, 'pages')),
      public: new FileRef(join(__dirname, 'public')),
    },
    skipStart: true,
  })

  const ctx = {
    basePath: '/docs',
    isDev: isNextDev,
    browser: (pathname: string, options?: BrowserOptions) =>
      next.browser(pathname, options),
    appDir: '',
    appPort: 0,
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
    ctx.appPort = Number(new URL(next.url).port)
    if (!isNextDev) {
      ctx.buildId = (await next.readFile('.next/BUILD_ID')).trim()
      ctx.buildPagesDir = join(next.testDir, '.next/server/pages')
    }
  }

  return { next, ctx, start }
}
