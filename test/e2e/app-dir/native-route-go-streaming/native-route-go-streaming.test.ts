import { request } from 'http'
import { once } from 'events'
import { createGunzip } from 'zlib'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// route.go is only supported by Turbopack. The test releases the handler's
// second chunk with a second request, which has to reach the process that
// holds the first; a deployment doesn't promise that.
// @force-gate turbopack && !deploy
describe('native-route-go-streaming', () => {
  const { next } = nextTestSetup({ files: __dirname })

  it.each([
    { title: 'without compression', id: 'plain', acceptEncoding: 'identity' },
    { title: 'with gzip', id: 'gzip', acceptEncoding: 'gzip' },
  ])(
    'delivers a flushed chunk before the handler writes the next one, $title',
    async ({ id, acceptEncoding }) => {
      const req = request(`${next.url}/stream?id=${id}`, {
        headers: { 'accept-encoding': acceptEncoding },
      })
      req.end()
      try {
        const [res] = await once(req, 'response')
        expect(res.statusCode).toBe(200)
        const compressed = acceptEncoding === 'gzip'
        expect(res.headers['content-encoding']).toBe(
          compressed ? 'gzip' : undefined
        )

        const body = compressed ? res.pipe(createGunzip()) : res
        const seen = { text: '', ended: false }
        body.on('data', (chunk: Buffer) => {
          seen.text += chunk.toString()
        })
        body.on('end', () => {
          seen.ended = true
        })

        // The handler has flushed its first chunk and is waiting for the POST.
        await retry(() => {
          expect(seen).toEqual({ text: 'first\n', ended: false })
        })

        const released = await next.fetch(`/stream?id=${id}`, {
          method: 'POST',
        })
        expect(released.status).toBe(200)
        await retry(() => {
          expect(seen).toEqual({ text: 'first\nsecond\n', ended: true })
        })
      } finally {
        req.destroy()
      }
    }
  )
})
