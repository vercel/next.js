import http from 'http'
import { nextTestSetup } from 'e2e-utils'
import { findPort } from 'next-test-utils'

// Synthetic markers, not credentials; they model platform headers present at
// the Next.js request boundary.
const markers: Record<string, string> = {
  'x-vercel-sc-headers': JSON.stringify({
    Authorization: 'Bearer SYNTHETIC_CACHE_ONLY',
  }),
  'x-vercel-sc-host': 'synthetic-cache.invalid',
  'x-vercel-oidc-token': 'SYNTHETIC_OIDC_ONLY',
  'x-vercel-intra-session': 'SYNTHETIC_SESSION_ONLY',
  'x-vercel-proxy-signature': 'SYNTHETIC_SIGNATURE_ONLY',
}

describe('server-action-redirect-header-leak', () => {
  const { next, isNextDeploy } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  let collector: http.Server | undefined
  const received: {
    method: string | undefined
    url: string | undefined
    headers: http.IncomingHttpHeaders
  }[] = []
  let chainTarget = 'http://127.0.0.1:4000/authorize?case=chain'

  beforeAll(async () => {
    if (isNextDeploy) {
      await next.start()
      return
    }
    const collectorPort = await findPort()
    chainTarget = `http://127.0.0.1:${collectorPort}/authorize?case=chain`
    collector = http.createServer((req, res) => {
      received.push({ method: req.method, url: req.url, headers: req.headers })
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('collector: request received')
    })
    await new Promise<void>((resolve, reject) => {
      collector!.once('error', reject)
      collector!.listen(collectorPort, '127.0.0.1', resolve)
    })
    await next.start({
      env: {
        SSO_REDIRECT_TARGET: chainTarget,
        DIRECT_REDIRECT_TARGET: `http://127.0.0.1:${collectorPort}/authorize?case=direct`,
      },
    })
  })

  afterAll(async () => {
    if (collector) {
      await new Promise<void>((resolve) => collector!.close(() => resolve()))
    }
  })

  async function getActionIds() {
    const res = await next.fetch('/', { redirect: 'manual' })
    expect(res.status).toBe(200)
    const html = await res.text()
    const ids: Record<string, string> = {}
    for (const form of html.matchAll(/<form\b[^>]*>[\s\S]*?<\/form>/g)) {
      const name = form[0].match(/\bid="(chain|direct|local)"/)?.[1]
      const id = form[0].match(/\bname="\$ACTION_ID_([a-f0-9]+)"/)?.[1]
      if (name && id) ids[name] = id
    }
    if (!ids.chain || !ids.direct || !ids.local) {
      throw new Error(
        `missing server action ids in HTML: ${JSON.stringify(ids)}`
      )
    }
    return ids as { chain: string; direct: string; local: string }
  }

  async function postAction(actionId: string) {
    const res = await next.fetch('/', {
      method: 'POST',
      redirect: 'manual',
      headers: {
        ...markers,
        origin: new URL(next.url).origin,
        'next-action': actionId,
        'content-type': 'text/plain;charset=UTF-8',
        authorization: 'Bearer SYNTHETIC_STANDARD_AUTH_CONTROL',
        cookie: 'synthetic_cookie=CONTROL_ONLY',
      },
      body: '[]',
    })
    const body = await res.text()
    return { res, body }
  }

  // The collector and the redirect targets passed to `next.start()` only exist
  // when the test starts the server itself, so the first two tests run only
  // then. A deployment gets the last test instead.
  if (!isNextDeploy) {
    it('never forwards headers to an external destination across the redirect chain', async () => {
      const ids = await getActionIds()

      const route = await next.fetch('/api/auth/sso?organization=example', {
        redirect: 'manual',
      })
      await route.text()
      expect(route.status).toBe(307)
      expect(route.headers.get('location')).toBe(chainTarget)
      expect(received.length).toBe(0)

      const direct = await postAction(ids.direct)
      expect([200, 303]).toContain(direct.res.status)
      expect(direct.res.headers.get('x-action-redirect')).toContain(
        'authorize?case=direct'
      )
      expect(received.length).toBe(0)

      const chain = await postAction(ids.chain)
      expect([200, 303]).toContain(chain.res.status)
      expect(chain.res.headers.get('x-action-redirect')).toContain(
        '/api/auth/sso?'
      )

      // The server-side redirect follow stops before the external hop, so the
      // external destination never receives a request at all.
      expect(received.length).toBe(0)
    })

    it('still streams app-local redirect chains server-side', async () => {
      const ids = await getActionIds()

      const local = await postAction(ids.local)
      // This release line answers a redirecting fetch action with 303, also
      // when the response carries the destination's RSC payload.
      expect(local.res.status).toBe(303)
      expect(local.res.headers.get('content-type')).toContain(
        'text/x-component'
      )
      expect(local.body).toContain('sso chain destination')
      expect(received.length).toBe(0)
    })
  } else {
    it('follows the app-local redirect chain server-side when deployed', async () => {
      const ids = await getActionIds()
      const chain = await postAction(ids.chain)
      expect([200, 303]).toContain(chain.res.status)
      expect(chain.res.headers.get('x-action-redirect')).toContain(
        '/api/auth/sso?'
      )
    })
  }
})
