import { loadPage } from '../../../__helpers__/browser.js'

it('runs a worker created by the page', async () => {
  const page = loadPage(import.meta.url)

  expect(await page.waitForMessage({ from: 'worker' })).toBe('hello')
  expect(page.errors).toEqual([])
})
