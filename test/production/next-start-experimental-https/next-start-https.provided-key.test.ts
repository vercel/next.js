import https from 'https'
import cheerio from 'cheerio'
import { nextTestSetup } from 'e2e-utils'
import { fetchViaRawHttp, renderViaRawHTTP } from 'next-test-utils'

describe('next start --experimental-https (provided certificate)', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: {
      NODE_EXTRA_CA_CERTS: './certificates/cluster.pem',
      __NEXT_EXPERIMENTAL_SWITCHYARD: '0',
    },
    startCommand: `pnpm next start --experimental-https --experimental-https-key ./certificates/localhost-key.pem --experimental-https-cert ./certificates/cluster.pem`,
  })

  async function invokeRedirectAction(pathname: string) {
    const html = await renderViaRawHTTP(next.url, '/action', {
      rejectUnauthorized: false,
    })
    const actionId = html.match(/\bname="\$ACTION_ID_([a-f0-9]+)"/)?.[1]
    if (!actionId) {
      throw new Error('Missing Server Action ID in rendered form')
    }

    return new Promise<{
      status: number | undefined
      contentType: string | undefined
      actionRedirect: string | undefined
      body: string
    }>((resolve, reject) => {
      const request = https.request(
        new URL(pathname, next.url),
        {
          method: 'POST',
          rejectUnauthorized: false,
          headers: {
            origin: new URL(next.url).origin,
            'next-action': actionId,
            'content-type': 'text/plain;charset=UTF-8',
          },
        },
        (incoming) => {
          const chunks: Buffer[] = []
          incoming.on('data', (chunk) => chunks.push(chunk))
          incoming.on('end', () => {
            const actionRedirect = incoming.headers['x-action-redirect']
            resolve({
              status: incoming.statusCode,
              contentType: incoming.headers['content-type'],
              actionRedirect: Array.isArray(actionRedirect)
                ? actionRedirect.join(',')
                : actionRedirect,
              body: Buffer.concat(chunks).toString(),
            })
          })
        }
      )
      request.on('error', reject)
      request.end('[]')
    })
  }

  it('should successfully load the app in app dir', async () => {
    expect(next.url).toInclude('https://')
    const html = await renderViaRawHTTP(next.url, '/1', {
      rejectUnauthorized: false,
    })
    expect(html).toContain('Hello from App')
  })

  it('should successfully load the app in pages dir', async () => {
    expect(next.url).toInclude('https://')
    const html = await renderViaRawHTTP(next.url, '/2', {
      rejectUnauthorized: false,
    })
    expect(html).toContain('Hello from Pages')
  })

  it('sets the forwarded protocol to https on the HTTPS listener', async () => {
    const response = await fetchViaRawHttp(next.url, '/protocol', {
      rejectUnauthorized: false,
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      forwardedProto: 'https',
      protocol: 'https:',
    })
  })

  it('serves an optimized next/image over HTTPS', async () => {
    const html = await renderViaRawHTTP(next.url, '/image', {
      rejectUnauthorized: false,
    })
    const $ = cheerio.load(html)
    const source = $('img[alt="HTTPS image"]').attr('src')
    expect(source).toMatch(/^\/_next\/image\?/)

    const response = await fetchViaRawHttp(next.url, source!, {
      rejectUnauthorized: false,
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toMatch(/^image\//)
    expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0)
  })

  it('streams a Server Action redirect with a non-localhost certificate', async () => {
    const response = await invokeRedirectAction('/action')

    expect(response.status).toBe(200)
    expect(response.contentType).toContain('text/x-component')
    expect(response.body).toContain('Hello from action target')
  })

  it('forwards a Server Action with a non-localhost certificate', async () => {
    const response = await invokeRedirectAction('/1')

    expect(response.status).toBe(200)
    expect(response.contentType).toContain('text/x-component')
    expect(response.actionRedirect).toContain('/action-target')
  })
})
