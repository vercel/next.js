import path from 'path'
import { retry } from 'next-test-utils'
import {
  persistDevCacheQuicklyEnv,
  waitForDevCacheWrite,
} from '../../../lib/turbopack-dev-cache'
import { setupLazyDynamicImportsTests } from './lazy-dynamic-imports.util'

// Lazy dynamic imports and the persistent dev cache under test are Turbopack's.
// @force-gate turbopack
describe('lazy-dynamic-imports restart', () => {
  const { next, assetsContaining } = setupLazyDynamicImportsTests({
    env: persistDevCacheQuicklyEnv,
  })

  it('keeps an activated import active after a restart with a warm cache', async () => {
    const session = await next.browser('/')
    await session.elementByCss('#load').click()
    await retry(async () => {
      expect(await session.elementByCss('#target').text()).toBe(
        'lazy-marker-9a4e'
      )
    })
    const activatedAt = Date.now()
    await session.get(next.url + '/untouched')
    expect(await session.elementByCss('#untouched-idle').text()).toBe(
      'untouched idle'
    )
    expect(await assetsContaining('untouched-marker-2d8c')).toHaveLength(0)
    await session.close()

    await waitForDevCacheWrite(next, activatedAt)
    await next.stop('SIGTERM')

    // Chunks of the first session can stay on disk. New markers prove that a
    // target was compiled by the restarted server.
    await next.patchFile(path.join('app', 'target.tsx'), (content) =>
      content.replace('lazy-marker-9a4e', 'activated-after-restart')
    )
    await next.patchFile(
      path.join('app', 'untouched', 'untouched-target.tsx'),
      (content) =>
        content.replace('untouched-marker-2d8c', 'untouched-after-restart')
    )
    await next.start()

    // Only load the pages. Clicking a button would activate its import.
    const browser = await next.browser('/untouched')
    expect(await browser.elementByCss('#untouched-idle').text()).toBe(
      'untouched idle'
    )
    await browser.get(next.url + '/')
    expect(await browser.elementByCss('#eager').text()).toBe(
      'eager-marker-7c2a'
    )
    await retry(async () => {
      expect(
        await assetsContaining('activated-after-restart')
      ).not.toHaveLength(0)
    })
    expect(await assetsContaining('untouched-after-restart')).toHaveLength(0)

    // Both imports still load in the restarted session.
    await browser.elementByCss('#load').click()
    await retry(async () => {
      expect(await browser.elementByCss('#target').text()).toBe(
        'activated-after-restart'
      )
    })
    await browser.get(next.url + '/untouched')
    await browser.elementByCss('#load-untouched').click()
    await retry(async () => {
      expect(
        await assetsContaining('untouched-after-restart')
      ).not.toHaveLength(0)
    })
  })
})
