import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('head-stream-cancel', () => {
  const { next, isNextDeploy } = nextTestSetup({
    files: __dirname,
  })

  async function getStats() {
    const res = await next.fetch('/stream?mode=stats')
    return res.json()
  }

  it('cancels the stream body after synthesizing HEAD from GET', async () => {
    const res = await next.fetch('/stream', { method: 'HEAD' })
    expect(res.status).toBe(200)
    expect(res.headers.get('x-handler-method')).toBe('HEAD')
    expect(await res.text()).toBe('')

    // Deploy: stream metrics are per lambda instance, later requests may hit another
    if (isNextDeploy) return

    await retry(async () => {
      const stats = await getStats()
      expect(stats.length).toBe(1)
      expect(stats[0].cancel).toBe(1)
      expect(stats[0].abort).toBe(0)
      expect(stats[0].active).toBe(false)
    })
  })

  it('cancels bounded backpressure-aware stream bodies after HEAD', async () => {
    for (let i = 0; i < 3; i++) {
      const res = await next.fetch('/stream?mode=bounded', { method: 'HEAD' })
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('')
    }

    // Deploy: queue metrics are per lambda instance, later requests may hit another
    if (isNextDeploy) return

    const boundedStats = async () =>
      (await getStats()).filter((s: any) => s.bounded)

    await retry(async () => {
      const stats = await boundedStats()
      expect(stats.length).toBe(3)
      for (const s of stats) {
        expect(s.cancel).toBe(1)
        expect(s.abort).toBe(0)
        expect(s.active).toBe(false)
      }
    })
  })

  it('cancels the stream when a GET response is disconnected', async () => {
    // `next.fetch` is node-fetch on this release line, whose body is a Node.js
    // stream. The global fetch gives a web stream, and cancelling its reader
    // closes the connection.
    const res = await fetch(new URL('/stream', next.url))
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    await reader.read()
    await reader.cancel()

    // Deploy: the hosting proxy absorbs the client disconnect before it reaches the route
    if (isNextDeploy) return

    await retry(async () => {
      const stats = await getStats()
      const control = stats[stats.length - 1]
      expect(control.method).toBe('GET')
      expect(control.cancel).toBe(1)
      expect(control.active).toBe(false)
    })
  })

  it('does not run GET for an explicit bodyless HEAD export', async () => {
    const before = isNextDeploy ? 0 : (await getStats()).length
    const res = await next.fetch('/bodyless', { method: 'HEAD' })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('')
    // GET sets x-handler-method; the explicit HEAD export does not
    expect(res.headers.get('x-handler-method')).toBeNull()

    // Deploy: stream metrics are per lambda instance, later requests may hit another
    if (isNextDeploy) return
    expect((await getStats()).length).toBe(before)
  })
})
