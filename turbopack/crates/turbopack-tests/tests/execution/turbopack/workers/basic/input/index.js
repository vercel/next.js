import { loadPage } from '../../../__helpers__/browser.js'

it('runs a worker created by the page', async () => {
  const page = loadPage(import.meta.url)

  expect(await page.waitForMessage({ from: 'worker' })).toBe('hello')
  expect(page.errors).toEqual([])
})

it('runs a worker created through globalThis.Worker', async () => {
  const page = loadPage(import.meta.url)

  expect(await page.waitForMessage({ from: 'global-this-worker' })).toBe(
    'hello from globalThis.Worker'
  )
  expect(page.errors).toEqual([])
})
