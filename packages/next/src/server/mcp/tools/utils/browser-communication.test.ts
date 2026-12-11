import {
  createBrowserRequest,
  handleBrowserPageResponse,
} from './browser-communication'
import { HMR_MESSAGE_SENT_TO_BROWSER } from '../../../dev/hot-reloader-types'

describe('createBrowserRequest', () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  function request(connections: number, settleMs?: number) {
    let requestId = ''
    const promise = createBrowserRequest<string>(
      HMR_MESSAGE_SENT_TO_BROWSER.REQUEST_CURRENT_ERROR_STATE,
      (message) => {
        if ('requestId' in message) requestId = String(message.requestId)
      },
      () => connections,
      5000,
      settleMs
    )
    return {
      promise,
      answer: (url: string) =>
        handleBrowserPageResponse(requestId, 'state', url),
    }
  }

  it('resolves as soon as every connection has answered', async () => {
    const { promise, answer } = request(2)
    answer('/a')
    answer('/b')
    await expect(promise).resolves.toMatchObject({
      responses: [{ url: '/a' }, { url: '/b' }],
      expectedCount: 2,
    })
  })

  it('waits the whole timeout for a connection that never answers', async () => {
    const { promise, answer } = request(2)
    answer('/a')
    let resolved = false
    promise.then(() => (resolved = true))
    await jest.advanceTimersByTimeAsync(4999)
    expect(resolved).toBe(false)
    await jest.advanceTimersByTimeAsync(1)
    await expect(promise).resolves.toEqual({
      responses: [{ url: '/a', data: 'state' }],
      expectedCount: 2,
    })
  })

  it('with a settle time, resolves with the answers it has once no other arrives', async () => {
    const { promise, answer } = request(3, 250)
    answer('/a')
    await jest.advanceTimersByTimeAsync(200)
    answer('/b')
    let resolved = false
    promise.then(() => (resolved = true))
    await jest.advanceTimersByTimeAsync(249)
    expect(resolved).toBe(false)
    await jest.advanceTimersByTimeAsync(1)
    await expect(promise).resolves.toMatchObject({
      responses: [{ url: '/a' }, { url: '/b' }],
      expectedCount: 3,
    })
  })

  it('rejects at the timeout when no connection answers', async () => {
    const { promise } = request(1, 250)
    const outcome = promise.then(
      () => 'resolved',
      (error: Error) => error.message
    )
    await jest.advanceTimersByTimeAsync(5000)
    expect(await outcome).toContain('Timeout waiting')
  })
})
