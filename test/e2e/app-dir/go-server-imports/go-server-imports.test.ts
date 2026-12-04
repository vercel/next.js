import fs from 'fs'
import path from 'path'
import { nextTestSetup } from 'e2e-utils'

// @force-gate turbopack && !dev
describe('go-server-imports', () => {
  const { next, isNextStart } = nextTestSetup({
    files: __dirname,
  })

  if (isNextStart) {
    it('traces the Go shared library and native addon for the route handler', async () => {
      const server = path.join(next.testDir, '.next/server')
      const libs = (
        fs.readdirSync(server, { recursive: true }) as string[]
      ).filter((file) =>
        /(^|\/)go-compute-[0-9a-f]{32}\.(so|dylib)$/.test(file)
      )
      expect(libs).toHaveLength(1)

      const trace = await next.readJSON(
        '.next/server/app/api/greet/route.js.nft.json'
      )
      expect(trace.files).toContain(
        path.relative('app/api/greet', libs[0]).split(path.sep).join('/')
      )
      expect(trace.files).toContainEqual(
        expect.stringMatching(
          /\/next\/native\/next-native-imports\.[\w-]+\.node$/
        )
      )
    })
  }

  it('calls imported Go function from a regular Server Component', async () => {
    const $ = await next.render$('/')
    expect($('#rsc-greeting').text()).toBe('Hello from Go, RSC!')
  })

  it('calls async Go function from a Route Handler without blocking the event loop', async () => {
    const res = await next.fetch('/api/greet', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'RouteHandler', delay: 120 }),
    })
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.result).toEqual({
      greeting: 'Hello from Go, RouteHandler!',
      length: 28,
    })
    expect(data.order).toEqual(['timer', 'go'])
  })

  it('propagates Go errors to the Route Handler', async () => {
    const res = await next.fetch('/api/greet', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'fail' }),
    })
    expect(res.status).toBe(400)
    const data = await res.json()
    expect(data.error).toContain('rejected name: fail')
  })
})
