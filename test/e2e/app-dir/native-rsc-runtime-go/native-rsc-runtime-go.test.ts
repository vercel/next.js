import fs from 'fs'
import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// Pages on the native RSC runtime that call functions of a Go package. The build
// compiles the package into a shared library with the host's Go and C toolchains, and
// the server loads it through the native imports addon, which ships in `next`. On
// Vercel, the builder provisions Go because of the fixture's app/provision-go/route.go;
// the runtime deploys only through the adapter.
// @force-gate turbopack && !dev && (!deploy || adapter)
describe('native-rsc-runtime-go', () => {
  const { next, isNextStart } = nextTestSetup({
    files: __dirname,
  })

  // The library is emitted with the page's server chunks, under a name with a hash of
  // its content.
  function findLibraries(): string[] {
    const server = path.join(next.testDir, '.next/server')
    return (fs.readdirSync(server, { recursive: true }) as string[]).filter(
      (file) => /(^|\/)go-greet-[0-9a-f]{32}\.(so|dylib)$/.test(file)
    )
  }

  // Loading Go breaks Node's default exit on a signal on macOS unless the addon repairs
  // it, and a server that doesn't exit spins forever. So a stop that hangs fails.
  async function stopWithin(signal: 'SIGINT' | 'SIGTERM', ms: number) {
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(`next start didn't exit within ${ms} ms of ${signal}`)
          ),
        ms
      )
    })
    try {
      await Promise.race([next.stop(signal), timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  // The build's output is local only under `next start`.
  if (isNextStart) {
    it('builds', async () => {
      expect(await next.hasFile('.next/BUILD_ID')).toBe(true)
    })

    it('emits the Go package as a shared library', async () => {
      const libraries = findLibraries()
      expect(libraries).toHaveLength(1)
      const library = path.join(next.testDir, '.next/server', libraries[0])
      expect(fs.statSync(library).size).toBeGreaterThan(0)
    })

    // A deployment's function gets the files the page's trace lists.
    it("lists the library and the addon in the page's trace", async () => {
      const [library] = findLibraries()
      const trace = await next.readJSON('.next/server/app/page.js.nft.json')
      expect(trace.files).toContain(
        path.relative('app', library).split(path.sep).join('/')
      )
      // From `next`'s native/.
      expect(trace.files).toContainEqual(
        expect.stringMatching(
          /\/next\/native\/next-native-imports\.[\w-]+\.node$/
        )
      )
    })
  }

  it("renders the Go functions' results", async () => {
    const $ = await next.render$('/')
    expect($('#greeting').text()).toBe('Hello, Andrew!')
    expect(JSON.parse($('#person').text())).toEqual({
      name: 'Andrew',
      tags: ['gopher'],
      address: { city: 'Lisbon' },
    })
  })

  it("doesn't block the JS thread while an async Go function runs", async () => {
    const $ = await next.render$('/')
    expect($('#order').text()).toBe('timer, Sleep')
  })

  // These stop and restart the server, which only `next start` can.
  if (isNextStart) {
    it('exits on SIGTERM with Go loaded', async () => {
      // Load Go in this server, so the test holds when it runs alone.
      const $ = await next.render$('/')
      expect($('#greeting').text()).toBe('Hello, Andrew!')
      await stopWithin('SIGTERM', 10_000)
    })

    // The page makes a failing call when the server starts with GO_CALL. The Go stack is
    // the error's cause, which the log prints after the error's own stack.
    it('answers 500 on a Go panic, with its message and Go stack', async () => {
      await next.start({ skipBuild: true, env: { GO_CALL: 'panic' } })
      const res = await next.fetch('/')
      expect(res.status).toBe(500)
      await retry(async () => {
        // The message is just the panic's, and the error's stack follows it.
        expect(next.cliOutput).toMatch(
          /Error: The Go function Explode panicked: the gopher tripped\n\s+at /
        )
        expect(next.cliOutput).toContain('[cause]: Error: goroutine ')
        // A frame of the panicking function, with its file.
        expect(next.cliOutput).toMatch(
          /native-rsc-runtime-go\/greet\.Explode\(/
        )
        expect(next.cliOutput).toMatch(
          /native-rsc-runtime-go\/greet\/greet\.go:\d+/
        )
      })
      await stopWithin('SIGTERM', 10_000)
    })

    it('answers 500 on a returned Go error', async () => {
      await next.start({ skipBuild: true, env: { GO_CALL: 'error' } })
      const res = await next.fetch('/')
      expect(res.status).toBe(500)
      await retry(async () => {
        expect(next.cliOutput).toContain('Error: Go refused: not today')
      })
      await stopWithin('SIGTERM', 10_000)
    })

    it('answers 500 on a call with the wrong arguments, with a TypeError', async () => {
      await next.start({ skipBuild: true, env: { GO_CALL: 'caller-error' } })
      const res = await next.fetch('/')
      expect(res.status).toBe(500)
      await retry(async () => {
        expect(next.cliOutput).toContain(
          'TypeError: Greet takes 1 argument (name), got 0'
        )
      })
      await stopWithin('SIGTERM', 10_000)
    })

    // Without `next start`'s own signal listeners, a signal goes to Node's default
    // handler, which is what loading Go breaks on macOS. The repair only runs on macOS,
    // and CI runs this suite on Linux, so CI doesn't cover it.
    it("exits on SIGINT on Node's default handler with Go loaded", async () => {
      await next.start({
        skipBuild: true,
        env: { NEXT_MANUAL_SIG_HANDLE: '1' },
      })
      const $ = await next.render$('/')
      expect($('#greeting').text()).toBe('Hello, Andrew!')
      await stopWithin('SIGINT', 10_000)
    })

    // An async function rejects with the same message and stack as a sync one throws.
    it('answers 500 on a panic in an async Go function', async () => {
      await next.start({ skipBuild: true, env: { GO_CALL: 'async-panic' } })
      const res = await next.fetch('/')
      expect(res.status).toBe(500)
      await retry(async () => {
        expect(next.cliOutput).toMatch(
          /Error: The Go function ExplodeLater panicked: the gopher tripped later\n\s+at /
        )
        expect(next.cliOutput).toContain('[cause]: Error: goroutine ')
        expect(next.cliOutput).toMatch(
          /native-rsc-runtime-go\/greet\.ExplodeLater\(/
        )
        expect(next.cliOutput).toMatch(
          /native-rsc-runtime-go\/greet\/later\.go:\d+/
        )
      })
      await stopWithin('SIGTERM', 10_000)
    })

    it('answers 500 on an error returned by an async Go function', async () => {
      await next.start({ skipBuild: true, env: { GO_CALL: 'async-error' } })
      const res = await next.fetch('/')
      expect(res.status).toBe(500)
      await retry(async () => {
        expect(next.cliOutput).toContain('Go refused later: not today')
      })
      await stopWithin('SIGTERM', 10_000)
    })
  }
})
