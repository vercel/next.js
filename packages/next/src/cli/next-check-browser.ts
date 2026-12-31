import type { Readable, Writable } from 'stream'
import { spawn, type ChildProcess } from 'child_process'
import { mkdtempSync, rmSync } from 'fs'
import { rm } from 'fs/promises'
import os from 'os'
import path from 'path'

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
      resolve: (result: { browserContextId: string }) => void
      reject: (error: Error) => void
      message: string
    }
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
        const { id, result, error } = JSON.parse(message)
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

  function send(method: string, params: Record<string, unknown> = {}) {
    return new Promise<{ browserContextId: string }>((resolve, reject) => {
      if (failure) return reject(failure)
      const id = ++nextId
      const timeout = setTimeout(() => {
        pending.delete(id)
        reject(new Error('Chromium timed out: ' + method))
      }, 20_000)
      const message = JSON.stringify({ id, method, params }) + '\0'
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
  // Most are sessions, so no script on a page can read them.
  let cookies: {
    name: string
    value: string
    url: string
    httpOnly: true
  }[] = []
  const signIn = async (browserContextId: string) => {
    if (cookies.length > 0)
      await send('Storage.setCookies', { browserContextId, cookies })
  }

  return {
    get failure() {
      return failure
    },
    /** False when it runs without a sandbox, which could not start here. */
    get sandboxed() {
      return sandboxed
    },
    /** Opens every page from now on with these cookies, a `cookie` header. */
    useCookies(origin: string, header: string) {
      cookies = header.split(';').flatMap((pair) => {
        const split = pair.indexOf('=')
        return split < 1
          ? []
          : {
              name: pair.slice(0, split).trim(),
              value: pair.slice(split + 1).trim(),
              url: origin,
              httpOnly: true as const,
            }
      })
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
