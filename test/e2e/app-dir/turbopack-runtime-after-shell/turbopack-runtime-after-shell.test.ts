import http from 'http'
import net from 'net'
import type { AddressInfo } from 'net'
import type { Page } from 'playwright'
import { nextTestSetup } from 'e2e-utils'
import { gate, retry } from 'next-test-utils'

const BOOTSTRAP_ATTRIBUTE = 'data-turbopack-bootstrap'
// React writes a completed Suspense boundary's content as a hidden segment.
const STREAMED_SEGMENT = '<div hidden id="S:'
// Hop-by-hop headers, and headers the proxy replaces.
const SKIPPED_REQUEST_HEADERS = new Set([
  'host',
  'accept-encoding',
  'connection',
  'upgrade',
  'keep-alive',
  'transfer-encoding',
  'te',
  'trailer',
  'proxy-connection',
])
// Hop-by-hop headers, and headers that no longer match the proxied body.
const SKIPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-length',
  'content-encoding',
])
const STAGE_TIMEOUT = 30_000

function withTimeout<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Timed out waiting for ${what}`)),
        STAGE_TIMEOUT
      )
    }),
  ]).finally(() => clearTimeout(timer))
}

type Gate = { promise: Promise<void>; release: () => void }
function createGate(): Gate {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

type StagedResponse = {
  headSent: Gate
  releaseShell: Gate
  shellSent: Gate
  releaseRest: Gate
  error: Error | undefined
}

type ProbeWindow = Window & {
  __loadedScripts?: string[]
  __appBootstrap?: { queuedBeforeInteractive: number; hasShell: boolean }
  __beforeRanAtHydration?: boolean
  __next_s?: unknown[]
}

/**
 * Proxies the app, and streams a `?staged` HTML response in stages the test
 * controls:
 * 1. the bytes up to `</head>`,
 * 2. the shell, in several writes with one split right before the
 *    `beforeInteractive` registration,
 * 3. everything from the first streamed Suspense segment on.
 * It fetches the real response, so it works against deployments too.
 */
function createStagingProxy(getTarget: () => string) {
  let staged: StagedResponse | undefined
  const server = http.createServer(async (req, res) => {
    const origin = new URL(getTarget()).origin
    const target = new URL(req.url!, origin)
    // Only proxy the app under test.
    if (target.origin !== origin) {
      res.writeHead(400)
      return res.end()
    }
    const state = target.searchParams.has('staged') ? staged : undefined
    const fail = (err: Error) => {
      if (state) {
        state.error ??= err
        state.headSent.release()
        state.shellSent.release()
      }
    }
    const headers = new Headers()
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined || SKIPPED_REQUEST_HEADERS.has(key)) continue
      headers.set(key, Array.isArray(value) ? value.join(', ') : value)
    }
    let upstream: Response
    try {
      upstream = await fetch(target, { headers, redirect: 'manual' })
    } catch (err) {
      fail(err as Error)
      res.writeHead(502)
      return res.end()
    }
    const responseHeaders: Record<string, string> = {}
    upstream.headers.forEach((value, key) => {
      if (!SKIPPED_RESPONSE_HEADERS.has(key)) responseHeaders[key] = value
    })
    res.writeHead(upstream.status, responseHeaders)
    if (!upstream.body) {
      fail(new Error(`No response body (status ${upstream.status})`))
      return res.end()
    }
    if (!state) {
      try {
        for await (const chunk of upstream.body) res.write(chunk)
      } catch {
        // The browser navigated away.
      }
      return res.end()
    }

    const write = (text: string) =>
      new Promise<void>((resolve) => res.write(text, () => resolve()))
    const decoder = new TextDecoder()
    let buffered = ''
    let stage: 'head' | 'shell' | 'rest' = 'head'
    try {
      for await (const chunk of upstream.body) {
        buffered += decoder.decode(chunk, { stream: true })
        if (stage === 'head') {
          const headEnd = buffered.indexOf('</head>')
          if (headEnd === -1) continue
          await write(buffered.slice(0, headEnd + '</head>'.length))
          buffered = buffered.slice(headEnd + '</head>'.length)
          stage = 'shell'
          state.headSent.release()
          await state.releaseShell.promise
        }
        if (stage === 'shell') {
          const segment = buffered.indexOf(STREAMED_SEGMENT)
          if (segment === -1) continue
          const shell = buffered.slice(0, segment)
          const registration = shell.lastIndexOf(
            '<script',
            shell.indexOf('self.__next_s')
          )
          if (registration <= 0) {
            throw new Error(`No beforeInteractive registration in: ${shell}`)
          }
          // Split right before the registration, then in a few more writes.
          await write(shell.slice(0, registration))
          await new Promise((resolve) => setTimeout(resolve, 300))
          const rest = shell.slice(registration)
          const size = Math.ceil(rest.length / 3)
          for (let i = 0; i < rest.length; i += size) {
            await write(rest.slice(i, i + size))
            await new Promise((resolve) => setTimeout(resolve, 100))
          }
          buffered = buffered.slice(segment)
          stage = 'rest'
          state.shellSent.release()
          await state.releaseRest.promise
        }
        await write(buffered)
        buffered = ''
      }
      if (stage !== 'rest') {
        throw new Error(`The response ended in stage "${stage}"`)
      }
      buffered += decoder.decode()
      if (buffered) await write(buffered)
    } catch (err) {
      fail(err as Error)
    }
    res.end()
  })

  return {
    async listen() {
      // Tunnel WebSocket upgrades, e.g. the dev server's HMR socket, which the
      // dev client needs to hydrate. Only the local dev server uses them.
      server.on('upgrade', (req, socket, head) => {
        const target = new URL(getTarget())
        const upstream = net.connect(Number(target.port || 80), target.hostname)
        upstream.on('connect', () => {
          const headers = Object.entries(req.headers)
            .map(
              ([key, value]) =>
                `${key}: ${key === 'host' ? target.host : value}`
            )
            .join('\r\n')
          upstream.write(
            `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n${headers}\r\n\r\n`
          )
          upstream.write(head)
          upstream.pipe(socket)
          socket.pipe(upstream)
        })
        upstream.on('error', () => socket.destroy())
        socket.on('error', () => upstream.destroy())
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', () => resolve())
      )
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    },
    close: () => {
      staged?.releaseShell.release()
      staged?.releaseRest.release()
      server.closeAllConnections()
      server.close()
    },
    stage(): StagedResponse {
      staged = {
        headSent: createGate(),
        releaseShell: createGate(),
        shellSent: createGate(),
        releaseRest: createGate(),
        error: undefined,
      }
      return staged
    },
  }
}

describe('turbopack-runtime-after-shell', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  const proxy = createStagingProxy(() => next.url)
  let proxyUrl: string
  beforeAll(async () => {
    proxyUrl = await proxy.listen()
  })
  afterAll(() => proxy.close())

  it('starts the app only after the shell, with beforeInteractive scripts queued', async () => {
    // The staged document doesn't finish loading until the test releases it,
    // and `browser.eval` waits for the load event, so use the page directly.
    let page!: Page
    const browser = await next.browser('/', {
      async beforePageLoad(p) {
        page = p
        await page.addInitScript(() => {
          const w = window as ProbeWindow
          // Head scripts that finished loading (and thus ran, if cached).
          const loadedScripts: string[] = []
          w.__loadedScripts = loadedScripts
          document.addEventListener(
            'load',
            (event) => {
              const target = event.target as HTMLScriptElement
              if (target.tagName === 'SCRIPT') loadedScripts.push(target.src)
            },
            true
          )
          // `appBootstrap` first sets `window.next`, then reads `__next_s`.
          let value: unknown
          Object.defineProperty(window, 'next', {
            configurable: true,
            get: () => value,
            set(next) {
              w.__appBootstrap ??= {
                queuedBeforeInteractive: (w.__next_s || []).length,
                hasShell: !!document.getElementById('shell'),
              }
              value = next
            },
          })
        })
      },
    })
    await browser.waitForElementByCss('#probe[data-hydrated="true"]')

    // Load through the proxy once so that every script is in the HTTP cache.
    await page.goto(`${proxyUrl}/`)
    await page.waitForSelector('#probe[data-hydrated="true"]')

    const staged = proxy.stage()
    try {
      await page.goto(`${proxyUrl}/?staged`, { waitUntil: 'commit' })
      await withTimeout(staged.headSent.promise, 'the head')
      expect(staged.error).toBeUndefined()

      // Every script in the head has loaded, so a cached script that starts
      // the app would already have run.
      await retry(async () => {
        expect(
          await page.evaluate(() => {
            const w = window as ProbeWindow
            if (!location.search.includes('staged') || document.body) {
              return false
            }
            const scripts = [
              ...document.head.querySelectorAll<HTMLScriptElement>(
                'script[src]:not([nomodule])'
              ),
            ]
            return scripts.every((s) => w.__loadedScripts?.includes(s.src))
          })
        ).toBe(true)
      })

      staged.releaseShell.release()
      await withTimeout(staged.shellSent.promise, 'the shell')
      expect(staged.error).toBeUndefined()

      // The app hydrates while the streamed Suspense content is still held, so
      // it didn't wait for the end of the document.
      await page.waitForSelector('#probe[data-hydrated="true"]')
      expect(
        await page.evaluate(() => ({
          appBootstrap: (window as ProbeWindow).__appBootstrap,
          beforeRanAtHydration: (window as ProbeWindow).__beforeRanAtHydration,
          streamed: !!document.getElementById('streamed'),
        }))
      ).toEqual({
        appBootstrap: { queuedBeforeInteractive: 1, hasShell: true },
        beforeRanAtHydration: true,
        streamed: false,
      })

      staged.releaseRest.release()
      expect(await page.textContent('#streamed')).toBe('streamed')
      expect(staged.error).toBeUndefined()
    } finally {
      // Don't leave the staged response held if an assertion failed.
      staged.releaseShell.release()
      staged.releaseRest.release()
      await browser.close()
    }
  })

  it('carries the bootstrap on the runtime script after the shell', async () => {
    const $ = await next.render$('/')
    const runtimeScripts = $(`script[${BOOTSTRAP_ATTRIBUTE}]`)
    if (!(await gate((c) => !c.dev && c.turbopack))) {
      expect(runtimeScripts).toHaveLength(0)
      return
    }

    expect(runtimeScripts).toHaveLength(1)
    const runtime = runtimeScripts.first()
    expect(runtime.closest('body')).toHaveLength(1)
    expect(runtime.attr('async')).toBeDefined()
    const [chunks, moduleIds] = JSON.parse(runtime.attr(BOOTSTRAP_ATTRIBUTE)!)
    expect(chunks.length).toBeGreaterThan(0)
    expect(moduleIds.length).toBeGreaterThan(0)

    // It comes after the `beforeInteractive` registration in the shell.
    const html = $.html()
    expect(html.indexOf(`${BOOTSTRAP_ATTRIBUTE}=`)).toBeGreaterThan(
      html.indexOf('self.__next_s')
    )
    // The runtime is still fetched early.
    expect(
      $(`head link[rel="preload"][as="script"][href="${runtime.attr('src')}"]`)
    ).toHaveLength(1)
    expect(
      $('script:not([src])')
        .toArray()
        .filter((script) => $(script).html()!.includes('TURBOPACK'))
    ).toEqual([])
  })
})
