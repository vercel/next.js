import { nextTestSetup } from 'e2e-utils'

// `external-head` is a server external package that renders a `<title>` with
// `next/head`. Loaded unbundled, its `next/head` reaches the Pages runtime
// through Next.js' require hook (`server/require-hook.ts`) instead of the
// user's bundler. A `next/head` child only reaches the HTML when its
// `HeadManagerContext` is the exact object the renderer provides, so the
// title shows that the unbundled require and the bundled route module use the
// same Pages runtime instance.
//
// `test/production/build-bundler-runtime-selection` covers the self-hosted
// load orders (instrumentation, custom server, standalone); this suite keeps
// the rendering itself covered in dev, start and deploy.
describe('external-next-head', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('renders next/head from a server external package', async () => {
    const $ = await next.render$('/')
    expect($('#page').text()).toBe('pages')
    expect($('title').text()).toBe('external-head-title')
  })
})
