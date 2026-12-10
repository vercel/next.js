import { createRequestTracker } from '../lib/e2e-utils/request-tracker'

type Listener = (arg: any) => unknown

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
    // Resolves once every listener, including async ones, has finished.
    async emit(event: 'request' | 'response', arg: unknown) {
      await Promise.all([...listeners[event]].map((cb) => cb(arg)))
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

// Node reports an unhandled rejection after the microtask queue has drained,
// before the next macrotask runs. Waiting for one `setImmediate` turn lets any
// rejection from the tracker's internal promise chain surface.
function nextEventLoopTurn() {
  return new Promise((resolve) => setImmediate(resolve))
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
          await browser.emit('request', fakeRequest)
        },
        { request: { pathname: '/form', method: 'POST' }, timeoutMs: 20 }
      )
    ).rejects.toThrow(
      'Did not intercept a response within 20ms of the action callback finishing'
    )

    await nextEventLoopTurn()

    expect(unhandled).toEqual([])
    expect(browser.listenerCount).toBe(0)
  })

  it('resolves with the captured response and cleans up', async () => {
    const browser = createFakeBrowser()
    const tracker = createRequestTracker(browser as unknown as TrackerBrowser)
    const fakeResponse = { request: () => fakeRequest, status: () => 200 }

    const [result, response] = await tracker.captureResponse(
      async () => {
        await browser.emit('request', fakeRequest)
        await browser.emit('response', fakeResponse)
        return 'done'
      },
      { request: { pathname: '/form', method: 'POST' }, timeoutMs: 1000 }
    )

    await nextEventLoopTurn()

    expect(result).toBe('done')
    expect(response).toBe(fakeResponse)
    expect(unhandled).toEqual([])
    expect(browser.listenerCount).toBe(0)
  })
})
