import fs from 'fs'
import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// App Router calls the async functions of a Go package from a Server Component, a
// route handler and a Server Action. The build compiles the package into a shared
// library with the host's Go and C toolchains, and the server loads it through the
// native imports addon, which ships in `next`.
// @force-gate turbopack && !deploy
describe('go-imports-app-router', () => {
  const { next, isNextStart } = nextTestSetup({
    files: __dirname,
  })

  // The build's output is local only under `next start`.
  if (isNextStart) {
    // A deployment's function gets the files the route's trace lists.
    it("lists the library and the addon in each route's trace", async () => {
      const server = path.join(next.testDir, '.next/server')
      const libraries = (
        fs.readdirSync(server, { recursive: true }) as string[]
      ).filter((file) => /(^|\/)go-greet-[0-9a-f]{32}\.(so|dylib)$/.test(file))
      expect(libraries).toHaveLength(1)
      for (const route of ['page', 'api/greet/route', 'action/page']) {
        const trace = await next.readJSON(
          `.next/server/app/${route}.js.nft.json`
        )
        const routeDir = path.dirname(path.join('app', route))
        expect(trace.files).toContain(
          path.relative(routeDir, libraries[0]).split(path.sep).join('/')
        )
        expect(trace.files).toContainEqual(
          expect.stringMatching(
            /\/next\/native\/next-native-imports\.[\w-]+\.node$/
          )
        )
      }
    })

    // Like other uncached I/O, a call outside `"use cache"` is left out of the
    // static shell, and one inside is prerendered into it.
    it('prerenders a cached call into the static shell', async () => {
      const shell = await next.readFile('.next/server/app/shell.html')
      expect(shell).toContain('Hello, cached!')
      expect(shell).toContain('<p id="fallback">Loading</p>')
      expect(shell).not.toContain('Hello, uncached!')
    })
  }

  it('renders the results of Go calls in a Server Component', async () => {
    const $ = await next.render$('/')
    expect($('#greeting').text()).toBe('Hello, Andrew!')
    expect(JSON.parse($('#person').text())).toEqual({
      name: 'Andrew',
      tags: ['gopher'],
      address: { city: 'Lisbon' },
    })
  })

  it("doesn't block the JS thread while a Go function runs", async () => {
    const $ = await next.render$('/')
    expect($('#order').text()).toBe('timer, Sleep')
  })

  it('renders cached and uncached calls', async () => {
    const $ = await next.render$('/shell')
    expect($('#cached').text()).toBe('Hello, cached!')
    expect($('#uncached').text()).toBe('Hello, uncached!')
  })

  it('answers with the result of a Go call in a route handler', async () => {
    const res = await next.fetch('/api/greet')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      name: 'Andrew',
      tags: ['gopher'],
      address: { city: 'Lisbon' },
    })
  })

  it('returns the result of a Go call from a Server Action', async () => {
    const browser = await next.browser('/action')
    await browser.elementByCss('#submit').click()
    await retry(async () => {
      expect(await browser.elementByCss('#greeting').text()).toBe(
        'Hello, Andrew!'
      )
    })
  })

  // The Go stack is the error's cause, which the log prints after the error's own
  // stack.
  it('answers 500 on a Go panic, with its message and Go stack', async () => {
    const outputIndex = next.cliOutput.length
    const res = await next.fetch('/api/greet?call=panic')
    expect(res.status).toBe(500)
    await retry(async () => {
      const output = next.cliOutput.slice(outputIndex)
      expect(output).toMatch(
        /Error: The Go function Explode panicked: the gopher tripped\n\s+at /
      )
      expect(output).toContain('[cause]: Error: goroutine ')
      // A frame of the panicking function, with its file.
      expect(output).toMatch(/go-imports-app-router\/greet\.Explode\(/)
      expect(output).toMatch(/go-imports-app-router\/greet\/greet\.go:\d+/)
    })
  })

  it('answers 500 on a returned Go error', async () => {
    const outputIndex = next.cliOutput.length
    const res = await next.fetch('/api/greet?call=error')
    expect(res.status).toBe(500)
    await retry(async () => {
      expect(next.cliOutput.slice(outputIndex)).toContain(
        'Error: Go refused: not today'
      )
    })
  })

  it('answers 500 on a call with the wrong arguments, with a TypeError', async () => {
    const outputIndex = next.cliOutput.length
    const res = await next.fetch('/api/greet?call=caller-error')
    expect(res.status).toBe(500)
    await retry(async () => {
      expect(next.cliOutput.slice(outputIndex)).toContain(
        'TypeError: Greet takes 1 argument (name), got 0'
      )
    })
  })

  it('reports a Go panic in a Server Component', async () => {
    const outputIndex = next.cliOutput.length
    await next.fetch('/fail?call=panic')
    await retry(async () => {
      const output = next.cliOutput.slice(outputIndex)
      expect(output).toContain(
        'Error: The Go function Explode panicked: the gopher tripped'
      )
      expect(output).toContain('[cause]: Error: goroutine ')
    })
  })

  it('reports a returned Go error in a Server Component', async () => {
    const outputIndex = next.cliOutput.length
    await next.fetch('/fail?call=error')
    await retry(async () => {
      expect(next.cliOutput.slice(outputIndex)).toContain(
        'Error: Go refused: not today'
      )
    })
  })
})
