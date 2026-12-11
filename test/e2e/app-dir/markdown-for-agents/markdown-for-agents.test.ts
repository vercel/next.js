import { nextTestSetup } from 'e2e-utils'

describe('markdown for agents', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('serves HTML without a markdown Accept header', async () => {
    const res = await next.fetch('/')
    const html = await res.text()
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(html).toContain('<h1>Home</h1>')
  })

  it('serves colocated page.md on the same URL', async () => {
    const res = await next.fetch('/', {
      headers: { Accept: 'text/markdown' },
    })
    const body = await res.text()
    expect(res.headers.get('content-type')).toContain('text/markdown')
    expect(res.headers.get('vary') || '').toMatch(/accept/i)
    expect(body).toContain('# Home')
    expect(body).toContain('Authored markdown')
    expect(body).not.toContain('<h1>')
  })

  it('auto-converts a page without page.md and documents actions', async () => {
    const res = await next.fetch('/about', {
      headers: { Accept: 'text/markdown' },
    })
    const body = await res.text()
    expect(res.headers.get('content-type')).toContain('text/markdown')
    expect(body).toContain('# About')
    expect(body).toContain('## Actions')
    expect(body).toContain('subscribe')
    expect(body).toContain('POST /about')
    expect(body).not.toContain('Site nav')
    expect(body).not.toContain('Footer chrome')
  })

  it('converts the request-time HTML of a page with a dynamic hole', async () => {
    const res = await next.fetch('/streamed', {
      headers: { Accept: 'text/markdown' },
    })
    const body = await res.text()
    expect(res.headers.get('content-type')).toContain('text/markdown')
    expect(body).toContain('# Streamed')
    // With Cache Components the page has a prerendered shell. Markdown
    // converted from that shell would only contain the Suspense fallback.
    expect(body).toContain('Dynamic section rendered at request time')
  })

  it('serves page.md for a page with a dynamic hole', async () => {
    const res = await next.fetch('/streamed-authored', {
      headers: { Accept: 'text/markdown' },
    })
    const body = await res.text()
    expect(res.headers.get('content-type')).toContain('text/markdown')
    expect(body).toContain('Authored markdown for a page with a dynamic hole.')
    expect(body).not.toContain('Dynamic section')
  })

  it('serves suffix URLs when markdown.suffix is enabled', async () => {
    const res = await next.fetch('/index.md')
    const body = await res.text()
    expect(res.headers.get('content-type')).toContain('text/markdown')
    expect(body).toContain('Authored markdown')
  })

  it('serves a nested suffix URL for a page without page.md', async () => {
    const res = await next.fetch('/about.md')
    const body = await res.text()
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/markdown')
    expect(body).toContain('# About')
    expect(body).not.toContain('Site nav')
  })
})
