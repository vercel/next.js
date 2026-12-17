import { loadPage } from '../../../__helpers__/browser.js'

it('gives a worker created in an async chunk of a worker the modules its parent loaded', async () => {
  const page = loadPage(import.meta.url)

  expect(await page.waitForMessage({ from: 'nested' })).toBe('async-only')
  expect(page.errors).toEqual([])
})
