import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { load } from 'cheerio'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { getRouteCacheKey } from 'next/dist/server/lib/route-cache-key'
import { RouteKind } from 'next/dist/server/route-kind'

// A render that started before its tag was invalidated read data from before
// the invalidation. When it finishes afterwards, the route entry it writes
// must still be expired by that invalidation.
describe('update-tag-in-flight-render', () => {
  let value = 'initial'
  // While set, data requests wait for it before responding.
  let held: Promise<void> | undefined
  let onRequest: (() => void) | undefined

  // Responds with the value at the time the request arrived.
  const service = createServer(async (_req, res) => {
    const data = value
    onRequest?.()
    await held
    res.end(data)
  })

  beforeAll(async () => {
    await new Promise<void>((resolve) =>
      service.listen(0, '127.0.0.1', resolve)
    )
  })

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      service.close((err) => (err ? reject(err) : resolve()))
    )
  })

  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  beforeAll(async () => {
    const { port } = service.address() as AddressInfo
    next.env.DATA_SERVICE_URL = `http://127.0.0.1:${port}`
    await next.start()
  })

  async function getData() {
    const res = await next.fetch('/settings')
    expect(res.status).toBe(200)
    return load(await res.text())('#data').text()
  }

  async function revalidate() {
    const res = await next.fetch('/revalidate', { method: 'POST' })
    expect(res.status).toBe(200)
    await res.text()
  }

  // The route entry as written by the default file-system cache handler.
  async function readPageEntry() {
    const key = getRouteCacheKey('/settings', {
      kind: RouteKind.APP_PAGE,
      sourceRoute: '/settings/page',
    })
    return fs.readFile(
      join(next.testDir, '.next/server', `${key}.html`),
      'utf8'
    )
  }

  it('does not serve a render that was in flight during the invalidation', async () => {
    expect(await getData()).toBe('initial')

    value = 'first'
    await revalidate()

    // Hold the data request of the next render, so it stays in flight.
    let release!: () => void
    held = new Promise((resolve) => (release = resolve))
    const requested = new Promise<void>((resolve) => (onRequest = resolve))
    const inFlight = getData()
    await requested
    onRequest = undefined

    // The data changes and the tag is invalidated while the render runs.
    value = 'second'
    await revalidate()

    release()
    held = undefined
    expect(await inFlight).toBe('first')
    // Wait for the in-flight render to be written to the route cache.
    await retry(async () => {
      expect(await readPageEntry()).toContain('first')
    })

    expect(await getData()).toBe('second')
  })
})
