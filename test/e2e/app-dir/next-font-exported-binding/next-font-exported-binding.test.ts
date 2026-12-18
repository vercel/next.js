import { nextTestSetup } from 'e2e-utils'

describe('next-font-exported-binding', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('applies a font class read from a module that also exports the font', async () => {
    const $ = await next.render$('/')
    expect($('p').text()).toBe('hello world')
    // The class name comes from `monoFont.className` in `lib/fonts.ts`.
    expect($('html').attr('class')).toMatch(/\S/)
  })
})
