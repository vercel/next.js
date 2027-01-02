import { nextTestSetup } from 'e2e-utils'

// Adaptive static generation runs during production builds.
// @force-gate !dev
describe('static-generation-adaptive', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('serves the right content for fast and slow prerendered pages', async () => {
    for (const id of ['0', '39', '40', '59']) {
      const $ = await next.render$(`/items/${id}`)
      expect($('#item').text()).toBe(`item ${id}`)
    }
  })
})
