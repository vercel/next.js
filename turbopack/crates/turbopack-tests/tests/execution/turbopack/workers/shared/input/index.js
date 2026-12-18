import { loadPage } from '../../../__helpers__/browser.js'

it('connects to a shared worker created by the page', async () => {
  const page = loadPage(import.meta.url)

  expect(await page.waitForMessage({ from: 'shared', to: 'page' })).toBe(
    'hello'
  )
  expect(page.errors).toEqual([])
})

it('connects to a shared worker created through globalThis.SharedWorker', async () => {
  const page = loadPage(import.meta.url)

  expect(
    await page.waitForMessage({ from: 'global-this-shared', to: 'page' })
  ).toBe('hello from globalThis.SharedWorker')
  expect(page.errors).toEqual([])
})
