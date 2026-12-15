import { spawn, type ChildProcess } from 'child_process'
import { randomBytes } from 'crypto'
import { promises as fs } from 'fs'
import { Agent, request } from 'http'
import { join, relative, isAbsolute } from 'path'

/**
 * Runs a compiled root `layout.go` worker and exchanges the JSON node-tree
 * protocol documented in `.agent/PROTOCOL_SPEC.md` with it.
 *
 * The lifecycle mirrors `NativeRouteManager` for `route.go`
 * (`native-route.external.ts`): the worker prints
 * `\x1eNEXT_GO_READY:<token>:<port>` on stdout, every request carries the
 * token in `x-next-internal-go-token`, and closing the worker's stdin asks
 * it to shut down. Unlike route workers, layout workers are invoked from
 * inside the App Router renderer (`create-component-tree`), so this manager
 * is a per-`distDir` singleton reached through `renderGoLayout` below.
 */

export type GoLayoutNode =
  | {
      t: 'element'
      tag: string
      attrs?: Array<[string, string | true]>
      children?: GoLayoutNode[]
    }
  | { t: 'text'; text: string }
  | { t: 'fragment'; children?: GoLayoutNode[] }
  | { t: 'slot'; name: string }
  | { t: 'deferred'; id: number }

export type GoLayoutCookie = {
  name: string
  value: string
  path?: string
  domain?: string
  maxAge?: number
  /** Unix seconds. */
  expires?: number
  httpOnly?: boolean
  secure?: boolean
  sameSite?: string
}

export type GoLayoutRequest = {
  method: string
  url: string
  headers: Record<string, string[]>
  params: Record<string, string[]>
  searchParams: Record<string, string[]>
  slots: string[]
}

export type GoLayoutResponse = {
  node?: GoLayoutNode
  redirect?: { url: string; status?: number }
  notFound?: boolean
  setCookies?: GoLayoutCookie[]
  error?: string
  /**
   * Deferred subtrees by id, present when the worker streams: the shell
   * node above arrives first and each promise resolves with its subtree
   * node (or rejects with the redirect/not-found digest error) as frames
   * complete.
   */
  deferred?: Map<number, Promise<GoLayoutNode>>
}

type GoLayoutWireResponse = Omit<GoLayoutResponse, 'deferred'> & {
  deferred?: boolean
  id?: number
  done?: boolean
}

type Worker = {
  child: ChildProcess
  token: string
  port: number
  agent: Agent
  active: number
  retired: boolean
  executable: string
}

/** A layout render that produces no response within this bound is aborted. */
const RENDER_TIMEOUT_MS = 60_000

class GoLayoutManager {
  private workers = new Map<string, Promise<Worker>>()
  /** The executable the most recent caller asked for, per descriptor. */
  private desiredByEntry = new Map<string, string>()
  private currentByEntry = new Map<
    string,
    { executable: string; worker: Worker }
  >()

  constructor(
    private readonly distDir: string,
    private readonly dev: boolean
  ) {}

  private async readExecutable(
    entry: string,
    kind: string
  ): Promise<{ executable: string; route?: string }> {
    const descriptor = JSON.parse(
      await fs.readFile(
        /* turbopackIgnore: true */ join(
          /* turbopackIgnore: true */ this.distDir,
          'server',
          entry
        ),
        'utf8'
      )
    )
    if (
      typeof descriptor?.executable !== 'string' ||
      descriptor?.kind !== kind
    ) {
      throw new Error(`Invalid Go ${kind} descriptor`)
    }
    const goos = process.platform === 'win32' ? 'windows' : process.platform
    const goarch =
      process.arch === 'x64'
        ? 'amd64'
        : process.arch === 'ia32'
          ? '386'
          : process.arch
    if (descriptor.goos !== goos || descriptor.goarch !== goarch) {
      throw new Error(
        'Go layout output was built for a different OS or architecture'
      )
    }
    const serverDir = join(/* turbopackIgnore: true */ this.distDir, 'server')
    const executable = join(
      /* turbopackIgnore: true */ serverDir,
      descriptor.executable
    )
    const localPath = relative(serverDir, executable)
    if (localPath.startsWith('..') || isAbsolute(localPath)) {
      throw new Error('Go layout executable is outside the server output')
    }
    return {
      executable,
      ...(typeof descriptor.route === 'string'
        ? { route: descriptor.route }
        : null),
    }
  }

  private async getWorker(entry: string, executable: string): Promise<Worker> {
    // Record the desired generation for this descriptor before waiting for
    // readiness: an older start that finishes late must not replace a
    // newer worker for the same descriptor.
    this.desiredByEntry.set(entry, executable)
    let pending = this.workers.get(executable)
    if (!pending) {
      pending = this.launch(entry, executable)
      this.workers.set(executable, pending)
      pending.catch(() => {
        if (this.workers.get(executable) === pending) {
          this.workers.delete(executable)
        }
      })
    }
    const worker = await pending
    if (worker.retired) {
      // A retired worker (superseded, then its executable restored by an
      // edit) must not be reused: evict it by identity and start fresh.
      // retire() already evicts, but a worker retired while cached by a
      // concurrent caller can land here first.
      this.evict(worker)
      return this.getWorker(entry, this.desiredByEntry.get(entry) ?? executable)
    }
    if (this.desiredByEntry.get(entry) !== executable) {
      // Superseded while starting. Retire ours and switch to the desired
      // generation instead of publishing the stale worker.
      this.retire(worker)
      return this.getWorker(entry, this.desiredByEntry.get(entry)!)
    }
    const previous = this.currentByEntry.get(entry)
    if (previous && previous.worker !== worker) {
      this.retire(previous.worker)
    }
    this.currentByEntry.set(entry, { executable, worker })
    return worker
  }

  /** Remove this worker from the reuse cache if it is still the entry. */
  private evict(worker: Worker) {
    const pending = this.workers.get(worker.executable)
    pending
      ?.then((current) => {
        if (
          current === worker &&
          this.workers.get(worker.executable) === pending
        ) {
          this.workers.delete(worker.executable)
        }
      })
      .catch(() => {})
  }

  private retire(worker: Worker) {
    worker.retired = true
    // Evict from reuse immediately (the process stays alive below until
    // active renders drain, so an executable restored by an edit launches
    // a fresh worker instead of reusing this retired one).
    this.evict(worker)
    if (worker.active === 0) {
      this.finishRetire(worker)
    }
  }

  private finishRetire(worker: Worker) {
    worker.agent.destroy()
    worker.child.stdin?.end()
  }

  private async launch(entry: string, executable: string): Promise<Worker> {
    const token = randomBytes(32).toString('hex')
    const child = spawn(/* turbopackIgnore: true */ executable, [], {
      stdio: ['pipe', 'pipe', 'inherit'],
      env: { ...process.env, __NEXT_GO_TOKEN: token },
      windowsHide: true,
    })
    const worker: Worker = {
      child,
      token,
      port: 0,
      agent: new Agent({ keepAlive: true }),
      active: 0,
      retired: false,
      executable,
    }
    try {
      worker.port = await new Promise<number>((resolve, reject) => {
        const ready = child.stdout!
        const marker = Buffer.from(`\x1eNEXT_GO_READY:${token}:`)
        let message = Buffer.alloc(0)
        const timeout = setTimeout(() => {
          finish(new Error('Go layout did not become ready within 10 seconds'))
        }, 10_000)
        const finish = (error?: Error, port?: number) => {
          clearTimeout(timeout)
          ready.removeAllListeners()
          child.off('error', onError)
          child.off('exit', onExit)
          if (error) {
            reject(error)
          } else {
            ready.pipe(process.stdout, { end: false })
            resolve(port!)
          }
        }
        const onError = (error: Error) => finish(error)
        const onExit = () =>
          finish(new Error('Go layout exited before readiness'))
        child.once('error', onError)
        child.once('exit', onExit)
        ready.on('data', (data: Buffer) => {
          message = Buffer.concat([message, data])
          const index = message.indexOf(marker)
          if (index < 0) {
            const length = Math.max(0, message.length - marker.length + 1)
            process.stdout.write(message.subarray(0, length))
            message = message.subarray(length)
            return
          }
          process.stdout.write(message.subarray(0, index))
          message = message.subarray(index)
          const end = message.indexOf(10, marker.length)
          if (end < 0) return
          const port = Number(message.subarray(marker.length, end).toString())
          if (!Number.isInteger(port) || port <= 0 || port > 65535) {
            finish(new Error('Invalid Go layout port'))
            return
          }
          process.stdout.write(message.subarray(end + 1))
          finish(undefined, port)
        })
      })
    } catch (error) {
      child.kill()
      worker.agent.destroy()
      throw error
    }
    child.on('error', (error) => {
      console.error('Go layout process error:', error)
    })
    child.once('exit', () => {
      worker.retired = true
      worker.agent.destroy()
      // Remove map/current entries only if they still belong to this
      // process: a newer launch may have registered the same executable.
      this.evict(worker)
      if (this.currentByEntry.get(entry)?.worker === worker) {
        this.currentByEntry.delete(entry)
      }
      // Do not clear desiredByEntry here: a replacement launch for the same
      // executable may already have registered its generation, and clearing
      // by name would strand its retries on `undefined`.
    })
    return worker
  }

  async render(
    entry: string,
    kind: string,
    payload: GoLayoutRequest,
    signal?: AbortSignal
  ): Promise<GoLayoutResponse> {
    signal?.throwIfAborted()
    const { executable, route } = await this.readExecutable(entry, kind)
    const worker = await this.getWorker(entry, executable)
    signal?.throwIfAborted()
    const body = Buffer.from(JSON.stringify({ v: 1, ...payload }), 'utf8')
    worker.active++
    const release = () => {
      worker.active--
      if (worker.retired && worker.active === 0) {
        this.finishRetire(worker)
      }
    }
    try {
      const { response, done } = await this.requestWorker(
        worker,
        route,
        body,
        signal
      )
      // Streaming responses keep the worker active until the stream ends,
      // even though the caller already has the shell.
      void done.then(release, release)
      return response
    } catch (error) {
      release()
      throw error
    }
  }

  /**
   * Sends one IPC request. Resolves with the shell response as soon as its
   * first NDJSON line arrives; for streaming responses `done` settles when
   * the stream ends and `response.deferred` promises resolve per frame.
   */
  private requestWorker(
    worker: Worker,
    route: string | undefined,
    body: Buffer,
    signal: AbortSignal | undefined
  ): Promise<{ response: GoLayoutResponse; done: Promise<void> }> {
    return new Promise((resolve, reject) => {
      const onAbort = () =>
        req.destroy(signal?.reason ?? new Error('Go layout render aborted'))
      const req = request(
        {
          hostname: '127.0.0.1',
          port: worker.port,
          agent: worker.agent,
          method: 'POST',
          path: '/',
          headers: {
            'content-type': 'application/json',
            'content-length': body.length,
            'x-next-internal-go-token': worker.token,
            // Present on bundled production page workers, which select
            // the page handler by route; single-page workers ignore it.
            ...(route ? { 'x-next-go-page': route } : null),
          },
          signal,
        },
        (res) => {
          const status = res.statusCode || 502
          res.setEncoding('utf8')
          let buffer = ''
          const queue: string[] = []
          let ended = false
          let streamError: unknown
          let notify: (() => void) | undefined
          const wake = () => {
            const current = notify
            notify = undefined
            current?.()
          }
          const waitForWake = () =>
            new Promise<void>((r) => {
              notify = r
            })
          const nextLine = async (): Promise<string | null> => {
            while (queue.length === 0 && !ended && !streamError) {
              await waitForWake()
            }
            if (queue.length > 0) return queue.shift()!
            if (streamError) throw streamError
            return null
          }
          res.on('data', (chunk: string) => {
            buffer += chunk
            let index: number
            while ((index = buffer.indexOf('\n')) >= 0) {
              queue.push(buffer.slice(0, index))
              buffer = buffer.slice(index + 1)
            }
            wake()
          })
          res.on('end', () => {
            if (buffer) queue.push(buffer)
            ended = true
            wake()
          })
          res.on('error', (error) => {
            streamError = error
            wake()
          })

          void (async () => {
            try {
              const first = await nextLine()
              if (first === null) {
                throw new Error('Go layout returned an empty response')
              }
              const parsed = JSON.parse(first) as GoLayoutWireResponse
              if (status >= 500 || parsed.error) {
                res.resume()
                throw new Error(
                  `Go layout failed: ${parsed.error || `status ${status}`}`
                )
              }
              if (!parsed.deferred) {
                if (!parsed.node && !parsed.redirect && !parsed.notFound) {
                  throw new Error(
                    'Go layout returned no node, redirect, or notFound'
                  )
                }
                res.resume()
                const { deferred: _wireDeferred, ...rest } = parsed
                resolve({ response: rest, done: Promise.resolve() })
                return
              }

              type DeferredEntry = {
                promise: Promise<GoLayoutNode>
                resolve: (node: GoLayoutNode) => void
                reject: (error: unknown) => void
                settled: boolean
              }
              const entries = new Map<number, DeferredEntry>()
              const ensure = (id: number): DeferredEntry => {
                let entry = entries.get(id)
                if (!entry) {
                  let resolveEntry!: (node: GoLayoutNode) => void
                  let rejectEntry!: (error: unknown) => void
                  const promise = new Promise<GoLayoutNode>((res_, rej_) => {
                    resolveEntry = res_
                    rejectEntry = rej_
                  })
                  // Consumers attach later; avoid unhandled-rejection noise
                  // for frames that arrive before they await.
                  promise.catch(() => {})
                  entry = {
                    promise,
                    settled: false,
                    resolve: (node) => {
                      entry!.settled = true
                      resolveEntry(node)
                    },
                    reject: (error) => {
                      entry!.settled = true
                      rejectEntry(error)
                    },
                  }
                  entries.set(id, entry)
                }
                return entry
              }
              const collectDeferredIds = (node: GoLayoutNode | undefined) => {
                if (!node) return
                if (node.t === 'deferred') {
                  ensure(node.id)
                } else if (node.t === 'element' || node.t === 'fragment') {
                  for (const child of node.children ?? []) {
                    collectDeferredIds(child)
                  }
                }
              }
              collectDeferredIds(parsed.node)

              const done = (async () => {
                try {
                  for (;;) {
                    const line = await nextLine()
                    if (line === null) break
                    const frame = JSON.parse(line) as GoLayoutWireResponse
                    if (frame.done) break
                    if (frame.id === undefined) continue
                    const entry = ensure(frame.id)
                    if (entry.settled) continue
                    if (frame.node) {
                      entry.resolve(frame.node)
                    } else if (frame.redirect) {
                      const digestStatus = frame.redirect.status ?? 307
                      const error = new Error(
                        `Redirect (${digestStatus}): ${frame.redirect.url}`
                      ) as Error & { digest: string }
                      error.digest = `NEXT_REDIRECT;replace;${frame.redirect.url};${digestStatus};`
                      entry.reject(error)
                    } else if (frame.notFound) {
                      const error = new Error(
                        'NEXT_HTTP_ERROR_FALLBACK;404'
                      ) as Error & { digest: string }
                      error.digest = 'NEXT_HTTP_ERROR_FALLBACK;404'
                      entry.reject(error)
                    } else {
                      entry.reject(
                        new Error(frame.error || 'Go deferred node failed')
                      )
                    }
                  }
                } catch (error) {
                  for (const entry of entries.values()) {
                    if (!entry.settled) entry.reject(error)
                  }
                  return
                }
                for (const entry of entries.values()) {
                  if (!entry.settled) {
                    entry.reject(
                      new Error(
                        'Go layout stream ended before a deferred node resolved'
                      )
                    )
                  }
                }
              })()

              const { deferred: _wireDeferred, ...shell } = parsed
              resolve({
                response: {
                  ...shell,
                  deferred: new Map(
                    [...entries].map(([id, entry]) => [id, entry.promise])
                  ),
                },
                done,
              })
            } catch (error) {
              reject(error)
            }
          })()
        }
      )
      req.on('error', reject)
      req.setTimeout(RENDER_TIMEOUT_MS, () => {
        req.destroy(
          new Error(`Go layout render timed out after ${RENDER_TIMEOUT_MS}ms`)
        )
      })
      signal?.addEventListener('abort', onAbort, { once: true })
      req.once('close', () => signal?.removeEventListener('abort', onAbort))
      req.end(body)
    })
  }
}

const managers = new Map<string, GoLayoutManager>()

function managerFor(distDir: string, dev: boolean): GoLayoutManager {
  let manager = managers.get(distDir)
  if (!manager) {
    manager = new GoLayoutManager(distDir, dev)
    managers.set(distDir, manager)
  }
  return manager
}

export function renderGoLayout(
  distDir: string,
  dev: boolean,
  payload: GoLayoutRequest,
  signal?: AbortSignal
): Promise<GoLayoutResponse> {
  return managerFor(distDir, dev).render(
    'go-layout.native.json',
    'layout',
    payload,
    signal
  )
}

export function renderGoPage(
  distDir: string,
  dev: boolean,
  entry: string,
  payload: GoLayoutRequest,
  signal?: AbortSignal
): Promise<GoLayoutResponse> {
  return managerFor(distDir, dev).render(entry, 'page', payload, signal)
}
