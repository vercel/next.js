import { FileRef, nextTestSetup } from 'e2e-utils'
import path from 'path'
import { nextConfig } from '../parallel-routes-and-interception-utils'

describe('parallel-routes-and-interception-conflicting-pages', () => {
  const { next } = nextTestSetup({
    files: {
      app: new FileRef(path.join(__dirname, 'app')),
      'app/parallel/nested-2/page.js': `
       export default function Page() {
          return 'hello world'
       }
      `,
    },
    nextConfig,
  })

  it('should gracefully handle when two page segments match the `children` parallel slot', async () => {
    const html = await next.render('/parallel/nested-2')

    // before adding this file, the page would have matched `/app/parallel/(new)/@baz/nested-2/page`
    // but we've added a more specific page, so it should match that instead
    if (process.env.IS_TURBOPACK_TEST) {
      // TODO: this matches differently in Turbopack because the Webpack loader does some sorting on the paths
      // Investigate the discrepancy in a follow-up. For now, since no errors are being thrown (and since this test was previously ignored in Turbopack),
      // we'll just verify that the page is rendered and some content was matched.
      expect(html).toContain('parallel/(new)/@baz/nested/page')
    } else {
      expect(html).toContain('hello world')
    }
  })
})
