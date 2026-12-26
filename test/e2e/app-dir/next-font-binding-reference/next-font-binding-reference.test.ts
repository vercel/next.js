import { nextTestSetup } from 'e2e-utils'

describe('next-font-binding-reference', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('applies a font class read from another export of the font module', async () => {
    const $ = await next.render$('/')
    expect($('p').text()).toBe('hello world')

    const className = $('html').attr('class')
    expect(className).toEqual(expect.any(String))
    expect(className).not.toBe('')
  })
})
