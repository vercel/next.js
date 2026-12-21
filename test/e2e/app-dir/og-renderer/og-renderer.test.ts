import { nextTestSetup } from 'e2e-utils'

describe('og-renderer', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it.each([undefined, 'resvg', 'sharp'])(
    'renders a PNG with renderer=%s',
    async (renderer) => {
      const res = await next.fetch(
        renderer ? `/api/og?renderer=${renderer}` : '/api/og'
      )
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('image/png')
    }
  )

  it('uses resvg by default', async () => {
    const [defaultRes, resvgRes] = await Promise.all([
      next.fetch('/api/og'),
      next.fetch('/api/og?renderer=resvg'),
    ])
    const [defaultBody, resvgBody] = await Promise.all([
      defaultRes.arrayBuffer(),
      resvgRes.arrayBuffer(),
    ])
    expect(Buffer.from(defaultBody).equals(Buffer.from(resvgBody))).toBe(true)
  })
})
