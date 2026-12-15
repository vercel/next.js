import fs from 'fs'
import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import type { NextDeployInstance } from '../../../lib/next-modes/next-deploy'

// @force-gate turbopack && (!deploy || adapter)
describe('go-imports', () => {
  const { next, isNextStart, isNextDeploy } = nextTestSetup({
    files: __dirname,
  })

  function captureLogs() {
    const outputIndex = next.cliOutput.length
    const since = new Date()
    const deadline = Date.now() + 60_000
    return {
      timeout: isNextDeploy ? 60_000 : 5_000,
      read: () =>
        isNextDeploy
          ? (next as NextDeployInstance).getRuntimeLogs({ since, deadline })
          : Promise.resolve(next.cliOutput.slice(outputIndex)),
    }
  }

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

  if (isNextStart) {
    it("lists the compiled Go .node addon in each route's trace", async () => {
      const server = path.join(next.testDir, '.next/server')
      const libraries = (
        fs.readdirSync(server, { recursive: true }) as string[]
      ).filter((file) => /(^|\/)go-greet-[0-9a-f]{32}\.node$/.test(file))
      expect(libraries).toHaveLength(1)
      expect(libraries[0]).toMatch(/^chunks\/go-greet-/)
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
            /\/next\/dist\/server\/lib\/native-imports-loader\.external\.js$/
          )
        )
      }
    })

    it('prerenders a cached call into the static shell and leaves uncached calls dynamic', async () => {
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

  it("doesn't block the JS thread and runs async Go calls concurrently", async () => {
    const $ = await next.render$('/')
    expect($('#rendezvous').text()).toBe('second,first')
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

  it('decodes large POST payloads inside Go without failing', async () => {
    const payload = 'a'.repeat(512 * 1024)
    const res = await next.fetch('/api/greet', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ payload }),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ size: payload.length })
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

  it('answers 500 on a Go panic, with its message and Go stack', async () => {
    const logs = captureLogs()
    const res = await next.fetch('/api/greet?call=panic')
    expect(res.status).toBe(500)
    await retry(async () => {
      const output = await logs.read()
      expect(output).toMatch(
        /Error: The Go function Explode panicked: the gopher tripped\n\s+at /
      )
      expect(output).toContain('[cause]: Error: goroutine ')
      expect(output).toMatch(/go-imports\/greet\.Explode\(/)
      expect(output).toMatch(/go-imports\/greet\/greet\.go:\d+/)
    }, logs.timeout)
  })

  it('answers 500 on a returned Go error', async () => {
    const logs = captureLogs()
    const res = await next.fetch('/api/greet?call=error')
    expect(res.status).toBe(500)
    await retry(async () => {
      expect(await logs.read()).toContain('Error: Go refused: not today')
    }, logs.timeout)
  })

  it('answers 500 on a call with the wrong arguments, with a TypeError', async () => {
    const logs = captureLogs()
    const res = await next.fetch('/api/greet?call=caller-error')
    expect(res.status).toBe(500)
    await retry(async () => {
      expect(await logs.read()).toContain(
        'TypeError: Greet takes 1 argument (name), got 0'
      )
    }, logs.timeout)
  })

  it('reports a Go panic in a Server Component', async () => {
    const logs = captureLogs()
    await next.fetch('/fail?call=panic')
    await retry(async () => {
      const output = await logs.read()
      expect(output).toContain(
        'Error: The Go function Explode panicked: the gopher tripped'
      )
      expect(output).toContain('[cause]: Error: goroutine ')
    }, logs.timeout)
  })

  it('reports a returned Go error in a Server Component', async () => {
    const logs = captureLogs()
    await next.fetch('/fail?call=error')
    await retry(async () => {
      expect(await logs.read()).toContain('Error: Go refused: not today')
    }, logs.timeout)
  })

  if (isNextStart) {
    it('exits on SIGTERM and on SIGINT with default Node signal handlers after loading Go', async () => {
      await next.stop()
      for (const signal of ['SIGTERM', 'SIGINT'] as const) {
        await next.start({
          skipBuild: true,
          env: { NEXT_MANUAL_SIG_HANDLE: '1' },
        })
        const res = await next.fetch('/api/greet')
        expect(res.status).toBe(200)
        await stopWithin(signal, 10_000)
      }
    })
  }
})
