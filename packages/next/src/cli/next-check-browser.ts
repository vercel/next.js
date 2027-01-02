import type { Readable, Writable } from 'stream'
import { spawn, type ChildProcess } from 'child_process'
import { mkdtempSync, rmSync } from 'fs'
import { rm } from 'fs/promises'
import os from 'os'
import path from 'path'
import { NEXT_INSTANT_TEST_COOKIE } from '../client/components/app-router-headers'
import type { CheckCookie } from './next-check-cookies'
import { withoutTerminalControls } from './next-check-terminal'

type Params = Record<string, unknown>

type NetworkEvent = { requestId: string }

export type Browser = ReturnType<typeof launchBrowser>
export type BrowserPage = Awaited<ReturnType<Browser['openPage']>>

// How long a page has to be quiet, with no request open and no change to the
// document, before what it shows is taken as final.
const QUIET_MS = 500
const SETTLE_TIMEOUT_MS = 10_000
/** How often a page that waits for nothing can be seen changing. */
const RESTLESS_LOOKS = 30

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// Chromium's debugging pipe works with an installed Chrome as well as
// Playwright's headless shell. No listening port or Playwright dependency.
export function launchBrowser(executable: string) {
  const profile = mkdtempSync(path.join(os.tmpdir(), 'next-check-'))
  let child: ChildProcess
  let input: Writable
  let stderr = ''
  let markExited: () => void
  const exited = new Promise<void>((resolve) => (markExited = resolve))
  const stop = () => {
    child.kill()
    try {
      rmSync(profile, { recursive: true, force: true })
    } catch {}
  }
  process.once('exit', stop)

  let nextId = 0
  let failure: Error | undefined
  const pending = new Map<
    number,
    {
      resolve: (result: any) => void
      reject: (error: Error) => void
      message: string
    }
  >()
  const listeners = new Map<
    string,
    (method: string, params: NetworkEvent) => void
  >()
  function fail(error: Error) {
    failure ??= error
    for (const request of pending.values()) request.reject(error)
    pending.clear()
  }
  // Messages are NUL-delimited JSON. A chunk can contain any part of
  // several responses, and concurrent contexts can reply out of order.
  let buffer = ''
  function receive(chunk: string) {
    const messages = (buffer + chunk).split('\0')
    buffer = messages.pop()!
    for (const message of messages) {
      try {
        const { id, result, error, method, params, sessionId } =
          JSON.parse(message)
        if (method) listeners.get(sessionId)?.(method, params)
        const request = pending.get(id)
        if (!request) continue
        pending.delete(id)
        if (error) request.reject(new Error(error.message))
        else request.resolve(result)
      } catch {
        fail(new Error('Invalid response from Chromium'))
      }
    }
  }

  // Containers and root users often cannot start Chromium's sandbox, and it
  // exits before it opens a page. Only then is it started again without one.
  function start(sandbox: boolean) {
    child = spawn(
      executable,
      [
        '--headless',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
        // While a Mac's display is off, some versions of Chromium stop drawing
        // after one frame: nothing would be seen to move. Elsewhere this only
        // takes the processor from the dev server.
        ...(process.platform === 'darwin'
          ? ['--disable-frame-rate-limit']
          : []),
        '--use-mock-keychain',
        '--password-store=basic',
        '--user-data-dir=' + profile,
        '--remote-debugging-pipe',
        ...(sandbox ? [] : ['--no-sandbox']),
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] }
    )
    input = child.stdio[3] as Writable
    const output = child.stdio[4] as Readable
    let answered = false
    let sandboxFailed = false
    stderr = ''
    child.stderr?.on('data', (chunk) => {
      stderr += chunk
      sandboxFailed ||= /no usable sandbox|no-sandbox|SUID sandbox/i.test(
        stderr
      )
      stderr = stderr.slice(-2000)
    })
    const canRetry = () => sandbox && process.platform === 'linux' && !answered
    const lost = (error: Error) => {
      // The pipe can break before the process reports why it exited.
      if (!canRetry()) fail(error)
    }
    child.once('error', fail)
    input?.on('error', lost)
    output?.on('error', lost)
    output?.setEncoding('utf8')
    output?.on('data', (chunk) => {
      answered = true
      receive(chunk)
    })
    child.once('close', () => {
      if (canRetry() && sandboxFailed && !closing) {
        sandboxed = false
        start(false)
        for (const { message } of pending.values()) input.write(message)
        return
      }
      fail(new Error(stderr.trim().split('\n').pop() || 'Chromium exited'))
      markExited()
    })
  }
  let closing = false
  let sandboxed = true
  start(true)

  function send<T = { browserContextId: string }>(
    method: string,
    params: Params = {},
    sessionId?: string
  ) {
    return new Promise<T>((resolve, reject) => {
      if (failure) return reject(failure)
      const id = ++nextId
      const timeout = setTimeout(() => {
        pending.delete(id)
        reject(new Error('Chromium timed out: ' + method))
      }, 20_000)
      const message = JSON.stringify({ id, method, params, sessionId }) + '\0'
      pending.set(id, {
        message,
        resolve(result) {
          clearTimeout(timeout)
          resolve(result)
        },
        reject(error) {
          clearTimeout(timeout)
          reject(error)
        },
      })
      input.write(message)
    })
  }

  // The cookies every page is opened with. They belong to the host, not to one
  // page: each context starts without any.
  let signInCookies: {
    name: string
    value: string
    url: string
    path: string
    httpOnly: boolean
    secure: boolean
  }[] = []
  const signIn = async (browserContextId: string) => {
    if (signInCookies.length > 0)
      await send('Storage.setCookies', {
        browserContextId,
        cookies: signInCookies,
      })
  }

  return {
    get failure() {
      return failure
    },
    /** False when it runs without a sandbox, which could not start here. */
    get sandboxed() {
      return sandboxed
    },
    /** Opens every page from now on with these cookies. */
    useCookies(origin: string, cookies: CheckCookie[]) {
      signInCookies = cookies.map(
        ({ name, value, httpOnly, path: cookiePath = '/', secure }) => ({
          name,
          value,
          url: origin,
          path: cookiePath,
          httpOnly,
          // Chromium refuses these names otherwise.
          secure: secure === true || /^__(Secure|Host)-/.test(name),
        })
      )
    },
    async open(url: string) {
      const { browserContextId } = await send('Target.createBrowserContext')
      const dispose = () =>
        send('Target.disposeBrowserContext', { browserContextId })
      try {
        await signIn(browserContextId)
        await send('Target.createTarget', { browserContextId, url })
      } catch (error) {
        // A context whose page never opened is not left behind.
        await dispose().catch(() => {})
        throw error
      }
      return dispose
    },
    /**
     * A blank page of its own that is driven from here, unlike `open`, whose
     * page only reports through the dev server.
     */
    async openPage(viewport: { width: number; height: number }) {
      const { browserContextId } = await send('Target.createBrowserContext')
      const dispose = () =>
        send('Target.disposeBrowserContext', { browserContextId })
      try {
        await signIn(browserContextId)
        const { targetId } = await send<{ targetId: string }>(
          'Target.createTarget',
          { browserContextId, url: 'about:blank' }
        )
        const { sessionId } = await send<{ sessionId: string }>(
          'Target.attachToTarget',
          { targetId, flatten: true }
        )
        const command = <T>(method: string, params?: Params) =>
          send<T>(method, params, sessionId)

        const open = new Set<string>()
        let lastRequest = Date.now()
        listeners.set(sessionId, (method, params) => {
          if (method === 'Network.requestWillBeSent') open.add(params.requestId)
          else if (
            method === 'Network.loadingFinished' ||
            method === 'Network.loadingFailed'
          )
            open.delete(params.requestId)
          else return
          lastRequest = Date.now()
        })
        await Promise.all([
          command('Page.enable'),
          command('Network.enable'),
          command('Emulation.setDeviceMetricsOverride', {
            ...viewport,
            deviceScaleFactor: 1,
            mobile: false,
          }),
          // A phone draws them over the page. Here one would take its width
          // from the page when it appears, and move what is centered.
          command('Emulation.setScrollbarsHidden', {
            hidden: viewport.width < 768,
          }),
          command('Page.addScriptToEvaluateOnNewDocument', {
            source: `(${trackChanges})()`,
          }),
        ])

        async function evaluate<T>(expression: string): Promise<T> {
          const { result, exceptionDetails } = await command<{
            result: { value: T }
            exceptionDetails?: { exception?: { description?: string } }
          }>('Runtime.evaluate', {
            expression,
            returnByValue: true,
            awaitPromise: true,
          })
          if (exceptionDetails) {
            // The page can choose what it throws, and it ends in the terminal.
            throw new Error(
              withoutTerminalControls(
                exceptionDetails.exception?.description ?? 'Evaluation failed'
              )
            )
          }
          return result.value
        }

        type Cookie = {
          name: string
          value: string
          domain: string
          path: string
        }
        const setCookies = (cookies: (Cookie & { expires?: number })[]) =>
          send('Storage.setCookies', { browserContextId, cookies })

        return {
          evaluate,
          /** Runs `source` at the start of every document the page loads. */
          addScript: (source: string) =>
            command('Page.addScriptToEvaluateOnNewDocument', { source }),
          async navigate(url: URL) {
            const before = [...open]
            const { errorText } = await command<{ errorText?: string }>(
              'Page.navigate',
              { url: url.href }
            )
            if (errorText) throw new Error(errorText)
            // What the last page still waited for, whose end is not told.
            for (const requestId of before) open.delete(requestId)
          },
          /** What is on screen as a PNG, without the dev tools. */
          async screenshot(): Promise<Buffer> {
            await evaluate(
              `document.querySelectorAll('nextjs-portal').forEach((portal) => { portal.style.display = 'none' })`
            )
            const { data } = await command<{ data: string }>(
              'Page.captureScreenshot'
            )
            return Buffer.from(data, 'base64')
          },
          /**
           * Holds back everything that is not prefetched, on this page and in
           * the client router, until `release`. The protocol of `instant()` in
           * `@next/playwright`. Needs Cache Components.
           */
          hold: (hostname: string) =>
            setCookies([
              {
                name: NEXT_INSTANT_TEST_COOKIE,
                value: JSON.stringify([0, `p${Math.random()}`]),
                domain: hostname,
                path: '/',
              },
            ]),
          /**
           * Whether an error is there in place of the page: what the server
           * answered with, or what the page turned into.
           */
          failed: () =>
            evaluate<'answered' | 'became' | false>(
              `performance.getEntriesByType('navigation')[0]?.responseStatus >= 500 ? 'answered' : document.documentElement?.id === '__next_error__' && 'became'`
            ),
          async release() {
            // The page writes the cookie again as it loads, which can land
            // after it was removed here.
            for (let attempt = 0; attempt < 5; attempt++) {
              const { cookies } = await send<{ cookies: Cookie[] }>(
                'Storage.getCookies',
                { browserContextId }
              )
              const held = cookies.filter(
                (cookie) => cookie.name === NEXT_INSTANT_TEST_COOKIE
              )
              if (held.length === 0) return
              await setCookies(
                held.map(({ name, value, domain, path: cookiePath }) => ({
                  name,
                  value,
                  domain,
                  path: cookiePath,
                  expires: 1,
                }))
              )
              await sleep(50)
            }
          },
          /**
           * Waits until the page has stopped changing. `false` when it had not
           * after `timeout`, such as a page that polls or shows a clock.
           *
           * A page that waits for slow data is as quiet as one that is done.
           * `waits` is an expression that is true in the page while it does.
           */
          async settled(
            timeout = SETTLE_TIMEOUT_MS,
            waits = 'false'
          ): Promise<boolean> {
            // Quiet from now on: what was just done, such as a release, has
            // not reached the network yet.
            lastRequest = Date.now()
            const deadline = Date.now() + timeout
            let looks = 0
            while (Date.now() < deadline) {
              if (failure) throw failure
              await sleep(100)
              if (open.size > 0 || Date.now() - lastRequest < QUIET_MS) {
                looks = 0
                continue
              }
              // A document that is being replaced has no context to run in.
              const quiet = await evaluate<number>(
                `${waits} ? -1 : document.readyState === 'complete' ? performance.now() - (window.__nextCheckChanged ?? 0) : 0`
              ).catch(() => 0)
              if (quiet >= QUIET_MS) return true
              if (quiet < 0) {
                looks = 0
                continue
              }
              // Nothing more arrives, and the page still changes: an animation
              // or a counter, which waiting does not end.
              if (++looks >= RESTLESS_LOOKS) return false
            }
            return false
          },
          async dispose() {
            listeners.delete(sessionId)
            await dispose()
          },
        }
      } catch (error) {
        await dispose().catch(() => {})
        throw error
      }
    },
    async close() {
      closing = true
      child.kill()
      const force = setTimeout(() => child.kill('SIGKILL'), 2000)
      await exited
      clearTimeout(force)
      try {
        await rm(profile, { recursive: true, force: true, maxRetries: 5 })
      } catch (error) {
        console.warn(
          'Could not remove the temporary Chromium profile: ' + String(error)
        )
      }
      process.off('exit', stop)
    },
  }
}

/** Runs in the page. */
function trackChanges() {
  const target = window as unknown as { __nextCheckChanged: number }
  target.__nextCheckChanged = performance.now()
  new MutationObserver(() => {
    target.__nextCheckChanged = performance.now()
  }).observe(document, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
  })
}
