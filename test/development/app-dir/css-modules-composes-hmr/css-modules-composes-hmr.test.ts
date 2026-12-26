import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// Whether one of the generated class names in `className` is for the local
// class `name`.
function hasClass(className: string, name: string) {
  return className
    .split(' ')
    .some((generated) => new RegExp(`(^|_)${name}(_|$)`).test(generated))
}

describe('css-modules-composes-hmr', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('updates classes composed from another module when its local composes change', async () => {
    const browser = await next.browser('/')

    const initial = await browser.elementByCss('#title').getAttribute('class')
    expect(hasClass(initial, 'title')).toBe(true)
    expect(hasClass(initial, 'shared')).toBe(true)
    expect(hasClass(initial, 'base')).toBe(true)
    expect(hasClass(initial, 'extra')).toBe(false)

    // Only the local `composes` of the composed module changes, not the
    // `composes ... from` references between the modules.
    await next.patchFile(
      'app/composed.module.css',
      (content) => content!.replace('composes: base;', 'composes: base extra;'),
      async () => {
        await retry(async () => {
          const className = await browser
            .elementByCss('#title')
            .getAttribute('class')
          expect(hasClass(className, 'extra')).toBe(true)
          expect(hasClass(className, 'base')).toBe(true)
        })
      }
    )
  })
})
