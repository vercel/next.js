import { createRequestTracker } from '../lib/e2e-utils/request-tracker'

type Listener = (arg: any) => void

// The tracker only uses `on`/`off` of the browser, so a minimal fake is enough.
type TrackerBrowser = Parameters<typeof createRequestTracker>[0]

function createFakeBrowser() {
  const listeners = {
    request: new Set<Listener>(),
    response: new Set<Listener>(),
  }
  return {
    on(event: 'request' | 'response', cb: Listener) {
      listeners[event].add(cb)
    },
    off(event: 'request' | 'response', cb: Listener) {
      listeners[event].delete(cb)
    },
    emit(event: 'request' | 'response', arg: unknown) {
      listeners[event].forEach((cb) => cb(arg))
    },
    get listenerCount() {
      return listeners.request.size + listeners.response.size
    },
  }
}

const fakeRequest = {
  url: () => 'https://example.com/form',
  method: () => 'POST',
  headers: () => ({}),
}

describe('createRequestTracker', () => {
  let unhandled: unknown[]
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason)
  }

  beforeEach(() => {
    unhandled = []
    process.on('unhandledRejection', onUnhandled)
    jest.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    process.off('unhandledRejection', onUnhandled)
    jest.restoreAllMocks()
  })

  it('rejects a timed-out capture without an unhandled rejection', async () => {
    const browser = createFakeBrowser()
    const tracker = createRequestTracker(browser as unknown as TrackerBrowser)

    await expect(
      tracker.captureResponse(
        async () => {
          browser.emit('request', fakeRequest)
        },
        { request: { pathname: '/form', method: 'POST' }, timeoutMs: 20 }
      )
    ).rejects.toThrow(
      'Did not intercept a response within 20ms of the action callback finishing'
    )

    // Let any rejection from the tracker's internal promise chain surface.
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(unhandled).toEqual([])
    expect(browser.listenerCount).toBe(0)
  })

  it('resolves with the captured response and cleans up', async () => {
    const browser = createFakeBrowser()
    const tracker = createRequestTracker(browser as unknown as TrackerBrowser)
    const fakeResponse = { request: () => fakeRequest, status: () => 200 }

    const [result, response] = await tracker.captureResponse(
      async () => {
        browser.emit('request', fakeRequest)
        // Request matching is async, so let it finish before the response.
        await new Promise((resolve) => setTimeout(resolve, 10))
        browser.emit('response', fakeResponse)
        return 'done'
      },
      { request: { pathname: '/form', method: 'POST' }, timeoutMs: 1000 }
    )

    expect(result).toBe('done')
    expect(response).toBe(fakeResponse)
    expect(unhandled).toEqual([])
    expect(browser.listenerCount).toBe(0)
  })
})
