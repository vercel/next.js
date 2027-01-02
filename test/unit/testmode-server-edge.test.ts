/**
 * @jest-environment node
 */
import { interceptTestApis } from 'next/dist/experimental/testmode/server-edge'

const interceptedSymbol = Symbol.for('next.testmode.intercepted')

describe('testmode server-edge interceptTestApis', () => {
  const originalFetch = global.fetch
  const globalState = globalThis as { [interceptedSymbol]?: boolean }

  afterEach(() => {
    global.fetch = originalFetch
    delete globalState[interceptedSymbol]
  })

  it('wraps fetch', () => {
    const restore = interceptTestApis()
    expect(global.fetch).not.toBe(originalFetch)

    restore()
    expect(global.fetch).toBe(originalFetch)
  })

  it('does not wrap fetch again when the server already intercepted it', () => {
    // Set by `interceptTestApis` in `testmode/server.ts`, which runs in the
    // same process as a Node.js proxy.
    globalState[interceptedSymbol] = true

    const restore = interceptTestApis()
    expect(global.fetch).toBe(originalFetch)

    restore()
    expect(global.fetch).toBe(originalFetch)
  })
})
