import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('app-dir actions no-op cookie mutations', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('should not revalidate on no-op set/delete while still emitting Set-Cookie, and should revalidate on real mutations', async () => {
    const browser = await next.browser('/')

    // Seed the initial cookie and refresh so server renders with test-cookie=initial-value
    await browser.eval(`document.cookie = 'test-cookie=initial-value; Path=/'`)
    await browser.refresh()

    expect(await browser.elementByCss('#cookie-val').text()).toBe(
      'Cookie: initial-value'
    )
    const initialRenderId = await browser.elementByCss('#render-id').text()

    let lastActionHeaders: Record<string, string> = {}
    let lastSetCookieHeaders: string[] = []
    browser.on('response', async (res) => {
      if (res.request().method() === 'POST') {
        lastActionHeaders = await res.allHeaders()
        const setCookie = (await res.headersArray())
          .filter((h) => h.name.toLowerCase() === 'set-cookie')
          .map((h) => h.value)
        lastSetCookieHeaders = setCookie
      }
    })

    // 1. No-op set (same value as existing cookie) -> should NOT revalidate, SHOULD emit Set-Cookie
    lastActionHeaders = {}
    lastSetCookieHeaders = []
    await browser.elementByCss('#btn-set-same').click()
    await retry(async () => {
      expect(await browser.elementByCss('#action-result').text()).toBe(
        'set-same'
      )
    })
    expect(lastActionHeaders['x-action-revalidated']).toBeUndefined()
    expect(lastSetCookieHeaders.join(';')).toContain(
      'test-cookie=initial-value'
    )
    expect(await browser.elementByCss('#render-id').text()).toBe(
      initialRenderId
    )

    // 2. No-op delete (cookie does not exist) -> should NOT revalidate, SHOULD emit Set-Cookie
    lastActionHeaders = {}
    lastSetCookieHeaders = []
    await browser.elementByCss('#btn-delete-missing').click()
    await retry(async () => {
      expect(await browser.elementByCss('#action-result').text()).toBe(
        'delete-missing'
      )
    })
    expect(lastActionHeaders['x-action-revalidated']).toBeUndefined()
    expect(lastSetCookieHeaders.join(';')).toContain('non-existent-cookie=;')
    expect(await browser.elementByCss('#render-id').text()).toBe(
      initialRenderId
    )

    // 3. Real set (value changed) -> SHOULD revalidate
    lastActionHeaders = {}
    await browser.elementByCss('#btn-set-updated').click()
    await retry(async () => {
      expect(await browser.elementByCss('#action-result').text()).toBe(
        'set-updated'
      )
      expect(await browser.elementByCss('#cookie-val').text()).toBe(
        'Cookie: updated-value'
      )
    })
    expect(lastActionHeaders['x-action-revalidated']).toBeDefined()
    const updatedRenderId = await browser.elementByCss('#render-id').text()
    expect(updatedRenderId).not.toBe(initialRenderId)

    // 4. Real delete (existing cookie) -> SHOULD revalidate
    lastActionHeaders = {}
    await browser.elementByCss('#btn-delete-existing').click()
    await retry(async () => {
      expect(await browser.elementByCss('#action-result').text()).toBe(
        'delete-existing'
      )
      expect(await browser.elementByCss('#cookie-val').text()).toBe(
        'Cookie: none'
      )
    })
    expect(lastActionHeaders['x-action-revalidated']).toBeDefined()
    expect(await browser.elementByCss('#render-id').text()).not.toBe(
      updatedRenderId
    )
  })
})
