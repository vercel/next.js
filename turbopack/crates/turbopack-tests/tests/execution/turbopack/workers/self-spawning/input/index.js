import { loadPage } from '../../../__helpers__/browser.js'

it('runs a worker that spawns another instance of itself', async () => {
  const page = loadPage(import.meta.url)

  expect(await page.waitForMessage({ from: '1' })).toBe(1)
  // Each nested instance is the same worker entry, created from inside a worker.
  expect(await page.waitForMessage({ from: '2' })).toBe(2)
  expect(await page.waitForMessage({ from: '3' })).toBe(3)
  expect(page.errors).toEqual([])
})
