import { nextTestSetup } from 'e2e-utils'

// With i18n, the build replaces the entries of automatically static pages
// (like `/about` and `/404`) in the pages manifest with one per locale. Their
// route modules still serve each locale.
describe('i18n-automatic-static-pages', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  async function expectPage(pathname: string, text: string, status = 200) {
    const res = await next.fetch(pathname)
    expect(res.status).toBe(status)
    expect(await res.text()).toContain(text)
  }

  it('serves automatically static pages in each locale', async () => {
    await expectPage('/', 'i18n index page')
    await expectPage('/fr', 'i18n index page')
    await expectPage('/about', 'i18n about page')
    await expectPage('/fr/about', 'i18n about page')
  })

  it('serves a server-rendered page in each locale', async () => {
    await expectPage('/gssp', 'i18n gssp page en')
    await expectPage('/fr/gssp', 'i18n gssp page fr')
  })

  it('serves the custom 404 page', async () => {
    await expectPage('/missing', 'i18n not found page', 404)
  })
})
