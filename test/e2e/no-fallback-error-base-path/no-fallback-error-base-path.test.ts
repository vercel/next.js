import { nextTestSetup } from 'e2e-utils'

describe('no-fallback-error-base-path', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it.each([
    ['/docs/blog/posts/b', 'en posts/b'],
    ['/docs/fr/blog/posts/b', 'fr posts/b'],
  ])(
    'should fall through to the catch-all route for %s',
    async (pathname, text) => {
      const $ = await next.render$(pathname)
      expect($('#catch-all').text()).toBe(text)
    }
  )
})
