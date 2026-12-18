import { nextTestSetup } from 'e2e-utils'

const errorPath = '/en/example/throw'

describe('Custom _error for a catch-all route', () => {
  const { next } = nextTestSetup({ files: __dirname })

  it('renders the custom error page when blocking fallback throws', async () => {
    const res = await next.fetch(errorPath)

    expect(res.status).toBe(500)
    expect(await res.text()).toContain('Custom server error fallback')
  })

  // This header is added by the Vercel error fallback, not by next start.
  // @force-gate vercel
  it('preserves the error status header on Vercel', async () => {
    const res = await next.fetch(errorPath)

    expect(res.headers.get('x-next-error-status')).toBe('500')
  })
})
