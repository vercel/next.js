import { loadPage } from '../../../__helpers__/browser.js'

it('connects the page and a worker to the same shared worker instance', async () => {
  const page = loadPage(import.meta.url)

  expect(await page.waitForMessage({ from: 'shared', to: 'page' })).toBe('dep')
  expect(await page.waitForMessage({ from: 'shared', to: 'worker' })).toBe(
    'dep'
  )
  // Both creators must use the same URL, or they would get separate instances.
  expect(page.sharedWorkerInstances.get('shared')).toBe(1)
  expect(page.errors).toEqual([])
})
