import https from 'https'
import { nextTestSetup } from 'e2e-utils'
import { renderViaRawHTTP } from 'next-test-utils'

describe('next start --experimental-https (provided certificate)', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: { NODE_EXTRA_CA_CERTS: './certificates/cluster.pem' },
    startCommand: `pnpm next start --experimental-https --experimental-https-key ./certificates/localhost-key.pem --experimental-https-cert ./certificates/cluster.pem`,
  })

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

  it('streams a Server Action redirect with a non-localhost certificate', async () => {
    const html = await renderViaRawHTTP(next.url, '/action', {
      rejectUnauthorized: false,
    })
    const actionId = html.match(/\bname="\$ACTION_ID_([a-f0-9]+)"/)?.[1]
    if (!actionId) {
      throw new Error('Missing Server Action ID in rendered form')
    }

    const response = await new Promise<{
      status: number | undefined
      contentType: string | undefined
      body: string
    }>((resolve, reject) => {
      const request = https.request(
        new URL('/action', next.url),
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
            resolve({
              status: incoming.statusCode,
              contentType: incoming.headers['content-type'],
              body: Buffer.concat(chunks).toString(),
            })
          })
        }
      )
      request.on('error', reject)
      request.end('[]')
    })

    expect(response.status).toBe(200)
    expect(response.contentType).toContain('text/x-component')
    expect(response.body).toContain('Hello from action target')
  })
})
