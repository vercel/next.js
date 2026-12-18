import { nextTestSetup } from 'e2e-utils'

// The `children` page and a named slot page at the same level both export
// `metadata.title`.
describe.each([false, true])(
  'parallel-routes-metadata-precedence (parallelRouteMetadata: %s)',
  (parallelRouteMetadata) => {
    const { next } = nextTestSetup({
      files: __dirname,
      nextConfig: {
        experimental: {
          parallelRouteMetadata,
        },
      },
    })

    it('should render both the children page and the slot page', async () => {
      const $ = await next.render$('/')
      expect($('#children-page').text()).toBe('children page')
      expect($('#slot-page').text()).toBe('slot page')
    })

    if (parallelRouteMetadata) {
      it('should prefer the children page metadata', async () => {
        // The parallel route metadata resolver selects a single branch and
        // prefers `children` when it defines metadata, independent of the
        // parallel route order.
        const $ = await next.render$('/')
        expect($('title').text()).toBe('from-children')
      })
    } else {
      it('should let the named slot page metadata override children', async () => {
        // `children` is always the first parallel route in the loader tree,
        // for both webpack and Turbopack. The default resolver merges the
        // branches in loader tree order (last wins), so the named slot is
        // applied after `children`.
        const $ = await next.render$('/')
        expect($('title').text()).toBe('from-slot')
      })
    }
  }
)
