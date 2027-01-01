import { loadPage } from '../../../__helpers__/browser.js'

it('runs a shared worker whose module a worker also imports', async () => {
  const page = loadPage(import.meta.url)

  expect(await page.waitForMessage({ from: 'shared', to: 'page' })).toBe(
    'hello'
  )
  expect(await page.waitForMessage({ from: 'worker' })).toBe('hello')
  expect(page.errors).toEqual([])
})
