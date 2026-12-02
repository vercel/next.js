import { nextTestSetup } from 'e2e-utils'

describe('proxy-headers-live-view', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('should observe writes to NextRequest.headers in headers()', async () => {
    const res = await next.fetch('/probe')
    expect(res.status).toBe(200)

    await expect(res.json()).resolves.toEqual({
      valueBeforeMutation: null,
      valueOnRequest: 'set-during-proxy',
      valueOnFirstView: 'set-during-proxy',
      valueOnSecondView: 'set-during-proxy',
      sameView: true,
      // Internal headers stay on the request for framework plumbing, and stay
      // hidden from userland `headers()`, even when they are written after the
      // first `headers()` call.
      internalHeaderOnRequest: 'set-during-proxy',
      internalHeaderOnView: null,
      internalHeaderIsIterated: false,
    })
  })

  it('should render pages that Proxy passes through', async () => {
    const $ = await next.render$('/')
    expect($('p').text()).toBe('hello world')
  })

  it.each(['empty', 'replace'])(
    'applies %s request headers without discarding the body',
    async (headers) => {
      for (const rewrite of [false, true]) {
        for (const method of ['GET', 'POST', 'DELETE', 'OPTIONS']) {
          const body = method === 'GET' ? undefined : 'body after replacement'
          const response = await next.fetch(
            `/header-overrides?headers=${headers}${rewrite ? '&rewrite' : ''}`,
            {
              method,
              headers: { 'x-original': 'remove me', cookie: 'original=value' },
              body,
            }
          )
          expect(response.status).toBe(200)
          expect(await response.json()).toEqual({
            body: body ?? '',
            original: null,
            added: headers === 'replace' ? 'replacement' : null,
            cookie: null,
          })
        }
      }
    }
  )
})
