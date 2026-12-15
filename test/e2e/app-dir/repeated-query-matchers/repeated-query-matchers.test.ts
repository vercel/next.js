import { nextTestSetup } from 'e2e-utils'

describe('repeated-query-matchers', () => {
  const { next, isNextDeploy } = nextTestSetup({
    files: __dirname,
  })

  const authenticated = {
    headers: { authorization: 'Bearer fixture-token' },
  }

  for (const mode of ['has', 'missing']) {
    describe(`/api/${mode}`, () => {
      it('serves a public document without authentication', async () => {
        const res = await next.fetch(`/api/${mode}?resource=public`)
        expect(res.status).toBe(200)
        expect(res.headers.get('x-matcher-guard')).toBeNull()
        const body = await res.json()
        expect(body).toEqual({
          resource: 'public',
          values: ['public'],
          document: 'PUBLIC_DOCUMENT_FIXTURE',
        })
      })

      it('rejects an unauthenticated private request', async () => {
        const res = await next.fetch(`/api/${mode}?resource=private`)
        expect(res.status).toBe(401)
        expect(res.headers.get('x-matcher-guard')).toBe('executed')
      })

      // The hosting platform evaluates Middleware matchers in deploy mode, so
      // this case only runs against the Next.js server.
      if (!isNextDeploy) {
        it('runs the guard when a benign duplicate value is appended', async () => {
          const res = await next.fetch(
            `/api/${mode}?resource=private&resource=public`
          )
          expect(res.status).toBe(401)
          expect(res.headers.get('x-matcher-guard')).toBe('executed')
          expect(await res.json()).toEqual({
            error: 'authentication required',
            guard: 'middleware',
          })
        })
      }

      it('serves a public document when every duplicate value is public', async () => {
        const res = await next.fetch(
          `/api/${mode}?resource=public&resource=public`
        )
        expect(res.status).toBe(200)
        expect(res.headers.get('x-matcher-guard')).toBeNull()
        const body = await res.json()
        expect(body).toEqual({
          resource: 'public',
          values: ['public', 'public'],
          document: 'PUBLIC_DOCUMENT_FIXTURE',
        })
      })

      it('runs the guard when the private value is last', async () => {
        const res = await next.fetch(
          `/api/${mode}?resource=public&resource=private`
        )
        expect(res.status).toBe(401)
        expect(res.headers.get('x-matcher-guard')).toBe('executed')
      })

      it('serves a private document to authenticated requests', async () => {
        const res = await next.fetch(
          `/api/${mode}?resource=private`,
          authenticated
        )
        expect(res.status).toBe(200)
        expect(res.headers.get('x-matcher-guard')).toBe('executed')
        const body = await res.json()
        expect(body.document).toBe('PRIVATE_DOCUMENT_FIXTURE')
      })
    })
  }

  describe('/api/control', () => {
    it('serves a public document without authentication', async () => {
      const res = await next.fetch('/api/control?resource=public')
      expect(res.status).toBe(200)
      expect(res.headers.get('x-matcher-guard')).toBeNull()
      const body = await res.json()
      expect(body.document).toBe('PUBLIC_DOCUMENT_FIXTURE')
    })

    it('rejects an unauthenticated private request', async () => {
      const res = await next.fetch('/api/control?resource=private')
      expect(res.status).toBe(401)
      expect(res.headers.get('x-matcher-guard')).toBe('executed')
    })

    // The hosting platform evaluates Middleware matchers in deploy mode, so
    // this case only runs against the Next.js server.
    if (!isNextDeploy) {
      it('runs the guard before the handler authorization when a benign duplicate value is appended', async () => {
        const res = await next.fetch(
          '/api/control?resource=private&resource=public'
        )
        expect(res.status).toBe(401)
        expect(res.headers.get('x-matcher-guard')).toBe('executed')
        expect(await res.json()).toEqual({
          error: 'authentication required',
          guard: 'middleware',
        })
      })
    }

    it('runs the guard when the private value is last', async () => {
      const res = await next.fetch(
        '/api/control?resource=public&resource=private'
      )
      expect(res.status).toBe(401)
      expect(res.headers.get('x-matcher-guard')).toBe('executed')
    })

    it('serves a private document to authenticated requests', async () => {
      const res = await next.fetch(
        '/api/control?resource=private',
        authenticated
      )
      expect(res.status).toBe(200)
      expect(res.headers.get('x-matcher-guard')).toBe('executed')
      const body = await res.json()
      expect(body.document).toBe('PRIVATE_DOCUMENT_FIXTURE')
    })
  })
})
