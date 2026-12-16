import { nextTestSetup } from 'e2e-utils'
import { gate } from 'next-test-utils'

describe('App Router CSS Module pruning', () => {
  const { next } = nextTestSetup({ files: __dirname })

  it('serves used client styles and server-side global effects', async () => {
    const $ = await next.render$('/')
    expect($('p').text()).toBe('Client component')
    expect($('p').attr('class')).toBeTruthy()

    const hrefs = $('link[rel="stylesheet"]')
      .map((_, el) => $(el).attr('href'))
      .get()
    const inlineStyles = $('style')
      .map((_, el) => $(el).text())
      .get()
    const linkedStyles = await Promise.all(
      hrefs.map(async (href) => {
        const res = await next.fetch(href)
        expect(res.ok).toBe(true)
        return res.text()
      })
    )
    const css = [...linkedStyles, ...inlineStyles].join('\n')

    expect(css).toContain('--css-module-pruning-used')
    expect(css).toContain('@property --css-module-pruning-global')
    if (await gate('turbopack && prod')) {
      expect(css).not.toContain('--css-module-pruning-unused')
    } else {
      expect(css).toContain('--css-module-pruning-unused')
    }
  })
})
