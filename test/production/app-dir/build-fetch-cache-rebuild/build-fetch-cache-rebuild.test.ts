import http from 'http'
import type { AddressInfo } from 'net'
import path from 'path'
import { load } from 'cheerio'
import { nextTestSetup } from 'e2e-utils'

/** Serves `v<n>`, and counts the requests for each path. */
async function startDataServer() {
  const requests: Record<string, number> = {}
  let version = 1
  const server = http.createServer((req, res) => {
    requests[req.url!] = (requests[req.url!] ?? 0) + 1
    res.end(`v${version}`)
  })
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve())
  )
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    setVersion: (next: number) => {
      version = next
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

describe.each(['default', 'cache-components'])(
  'fetch cache across builds (%s)',
  (fixture) => {
    const { next } = nextTestSetup({
      files: path.join(__dirname, fixture),
      skipStart: true,
    })

    let dataServer: Awaited<ReturnType<typeof startDataServer>>

    beforeAll(async () => {
      dataServer = await startDataServer()
    })
    afterAll(() => dataServer.close())

    async function build() {
      const { exitCode, cliOutput } = await next.build({
        env: { DATA_URL: dataServer.url },
      })
      if (exitCode !== 0) throw new Error(cliOutput)
    }

    async function prerendered(page: string) {
      const html = await next.readFile(`.next/server/app/${page}.html`)
      return load(html)('#value').text()
    }

    it('should fetch again in a new build when the fetch has no cache options', async () => {
      const pages = fixture === 'default' ? ['plain', 'shared'] : ['index']

      await build()
      for (const page of pages) expect(await prerendered(page)).toBe('v1')
      // Pages of one build still share the response.
      expect(dataServer.requests['/implicit']).toBe(1)

      dataServer.setVersion(2)
      await build()
      for (const page of pages) expect(await prerendered(page)).toBe('v2')
      expect(dataServer.requests['/implicit']).toBe(2)

      if (fixture === 'default') {
        // An explicitly cached response is kept until it is revalidated.
        expect(await prerendered('force-cache')).toBe('v1')
        expect(dataServer.requests['/explicit']).toBe(1)
      }
    })
  }
)
