import { nextTestSetup } from 'e2e-utils'

// `__turbopack_chunks__` is a Turbopack-only feature.
;(process.env.IS_TURBOPACK_TEST ? describe : describe.skip)(
  'turbopack-chunks',
  () => {
    const { next } = nextTestSetup({ files: __dirname })

    const main = { random: 0.1234, b: 'hello world' }
    const alternate = { alternate: true }

    it('evaluates the chunks for a literal request', async () => {
      const response = await next.fetch('/api')
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual(main)
    })

    it.each(['conditional', 'interpolated'])(
      'evaluates the selected chunks for a %s request',
      async (mode) => {
        for (const [entry, expected] of [
          ['main', main],
          ['alternate', alternate],
        ] as const) {
          const response = await next.fetch(`/api?mode=${mode}&entry=${entry}`)
          expect(response.status).toBe(200)
          expect(await response.json()).toEqual(expected)
        }
      }
    )

    it('emits a tagged image using the configured asset prefix', async () => {
      const response = await next.fetch('/api?mode=image')
      expect(response.status).toBe(200)
      const { src } = await response.json()
      const normalImport = await next.fetch('/api?mode=reference')
      expect(normalImport.status).toBe(200)
      const reference = await normalImport.json()
      expect(src).toMatch(
        /^\/chunks-assets\/_next\/static\/(?:immutable\/)?media\/logo\.[\w-]+\.svg$/
      )
      expect(src.slice(0, src.lastIndexOf('/'))).toBe(
        reference.src.slice(0, reference.src.lastIndexOf('/'))
      )

      // Fetch from the origin, without the CDN prefix used in the image URL.
      const image = await next.fetch(src.slice('/chunks-assets'.length))
      expect(image.status).toBe(200)
      expect(await image.text()).toContain('rebeccapurple')
    })

    it('lets the caller catch a missing optional request', async () => {
      const response = await next.fetch('/api/optional')
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ paths: [], caught: true })
    })
  }
)
