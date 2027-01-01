import { nextTestSetup } from 'e2e-utils'

describe('next-font-export-read', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  // Regression test for #102989: removing the unused `font` export of `app/fonts.ts` must not
  // remove the font module, which the other exports read while the module is evaluated.
  it('keeps a next/font result that other exports read', async () => {
    const $ = await next.render$('/')
    expect($('p').text()).toBe('hello world')
    expect($('html').attr('class')).toMatch(/\S/)
    expect($('body').attr('class')).toMatch(/\S/)
    expect($('p').attr('style')).toMatch(/font-family:/)
  })
})
