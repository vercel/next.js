import { loadPage } from '../../../__helpers__/browser.js'

it('gives a nested worker the modules only one of the workers loading its async chunk has, with production chunking', async () => {
  const page = loadPage(import.meta.url)

  // `w1` never loaded `w2only.js` itself.
  expect(await page.waitForMessage({ from: 'n-from-w1' })).toBe('w2only')
  expect(await page.waitForMessage({ from: 'n-from-w2' })).toBe('w2only')
  expect(page.errors).toEqual([])
})
