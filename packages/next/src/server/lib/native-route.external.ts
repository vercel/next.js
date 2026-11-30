import { spawn, type ChildProcess } from 'child_process'
import { randomBytes } from 'crypto'
import { promises as fs } from 'fs'
import {
  Agent,
  request,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from 'http'
import { join, relative, isAbsolute } from 'path'
import { PassThrough, Readable, pipeline, type Transform } from 'stream'
import { createBrotliDecompress, createUnzip } from 'zlib'
import {
  NATIVE_ROUTE_HEADER,
  nativeRouteHeaderValue,
  proxyNativeRequest,
} from './native-route-proxy'
import {
  distinctHeaders,
  HOP_BY_HOP_HEADERS,
  prepareNativeRequestHeaders,
} from './native-headers'

const noop = () => {}

/** A route's descriptor: its executable, and its route ID within it. */
interface NativeTarget {
  executable: string
  /** The route ID without basePath, such as `/users/[id]`. Absent for proxy.go. */
  route: string | undefined
}

// The middleware response pipeline expects decoded bytes and removes the
// encoded body's Content-Encoding and Content-Length headers.
// TODO: Remove this decoder once terminal middleware responses can pass through
// their original encoded body with Content-Encoding and Content-Length intact,
// avoiding decompression here and potential recompression downstream.
function decodeMiddlewareBody(response: IncomingMessage): Readable {
  const contentEncoding = response.headers['content-encoding']
  if (!contentEncoding) return response
  const encodings = contentEncoding.split(',')
  if (encodings.length > 5) {
    throw new Error('Native middleware response has too many Content-Encodings')
  }
  const decoders: Array<() => Transform> = []
  for (let i = encodings.length - 1; i >= 0; i--) {
    const encoding = encodings[i].trim().toLowerCase()
    switch (encoding) {
      case '':
      case 'identity':
        break
      case 'gzip':
      case 'x-gzip':
      case 'deflate':
      case 'x-deflate':
        decoders.push(createUnzip)
        break
      case 'br':
        decoders.push(createBrotliDecompress)
        break
      default:
        throw new Error(
          `Unsupported native middleware Content-Encoding: ${encoding}`
        )
    }
  }
  if (decoders.length === 0) return response
  const decoded = new PassThrough()
  pipeline(
    [response, ...decoders.map((createDecoder) => createDecoder()), decoded],
    noop
  )
  return decoded
}

interface Worker {
  child: ChildProcess
  token: string
  port: number
  agent: Agent
  active: number
  retired: boolean
  killTimer: ReturnType<typeof setTimeout> | undefined
  /** Pages already reported to the worker observer. */
  announced: Set<string>
}

/**
 * What NativeRouteManager reports about its workers: a worker is ready to
 * serve a page, or a worker takes no new requests (it exited, or is being
 * retired). Switchyard (switchyard.ts) uses this to send
 * route.go requests to workers itself.
 */
export type NativeRouteWorkerEvent =
  | Readonly<{
      event: 'worker'
      page: string
      address: string
      tokenHeader: string
      token: string
    }>
  // token identifies the worker: a new worker can get an exited one's port.
  | Readonly<{ event: 'gone'; address: string; token: string }>

let workerObserver: ((event: NativeRouteWorkerEvent) => void) | undefined

/**
 * Registers the one observer of every NativeRouteManager's workers, replacing
 * any earlier one. Pass undefined to stop observing.
 */
export function observeNativeRouteWorkers(
  observer: ((event: NativeRouteWorkerEvent) => void) | undefined
) {
  workerObserver = observer
}

function reportGone(worker: Worker) {
  if (worker.announced.size === 0) return
  worker.announced.clear()
  workerObserver?.({
    event: 'gone',
    address: `127.0.0.1:${worker.port}`,
    token: worker.token,
  })
}

/** Owns worker activation and lifetime, never compilation or filesystem watching. */
export class NativeRouteManager {
  private workers = new Map<string, Promise<Worker>>()
  private routes = new Map<string, string>()
  private targets = new Map<string, NativeTarget | Promise<NativeTarget>>()
  private closed = false
  private activePages: ReadonlySet<string> | undefined
  private allWorkers = new Set<Worker>()

  constructor(
    private readonly distDir: string,
    private readonly dev: boolean
  ) {}

  private async readTarget(entry: string): Promise<NativeTarget> {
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
      (descriptor.route !== undefined && typeof descriptor.route !== 'string')
    ) {
      throw new Error('Invalid native route descriptor')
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
        'Native route output was built for a different OS or architecture'
      )
    }
    const serverDir = join(/* turbopackIgnore: true */ this.distDir, 'server')
    const executable = join(
      /* turbopackIgnore: true */ serverDir,
      descriptor.executable
    )
    const localPath = relative(serverDir, executable)
    if (localPath.startsWith('..') || isAbsolute(localPath)) {
      throw new Error('Native route executable is outside the server output')
    }
    return { executable, route: descriptor.route }
  }

  private async start(executable: string): Promise<Worker> {
    const token = randomBytes(32).toString('hex')
    // A freshly written executable can briefly stay open for writing, for
    // example in a process forked while Turbopack wrote it. Spawning it then
    // fails with ETXTBSY until that handle closes, so retry for a short while.
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.launch(executable, token)
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException)?.code !== 'ETXTBSY' ||
          attempt >= 20
        )
          throw error
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)))
      }
    }
  }

  private async launch(executable: string, token: string): Promise<Worker> {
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
      killTimer: undefined,
      announced: new Set(),
    }
    try {
      worker.port = await new Promise<number>((resolve, reject) => {
        const ready = child.stdout as Readable
        const marker = Buffer.from(`\x1eNEXT_GO_READY:${token}:`)
        let message = Buffer.alloc(0)
        const timeout = setTimeout(() => {
          finish(
            new Error('Native route did not become ready within 10 seconds')
          )
        }, 10_000)
        const finish = (error?: Error, port?: number) => {
          clearTimeout(timeout)
          ready.removeAllListeners()
          child.off('error', onError)
          child.off('exit', onExit)
          if (error) reject(error)
          else {
            ready.pipe(process.stdout, { end: false })
            resolve(port!)
          }
        }
        const onError = (error: Error) => finish(error)
        const onExit = () =>
          finish(new Error('Native route exited before readiness'))
        child.once('error', onError)
        child.once('exit', onExit)
        ready.on('error', onError)
        ready.on('data', (data: Buffer) => {
          message = Buffer.concat([message, data])
          const index = message.indexOf(marker)
          if (index < 0) {
            // Forward logs while retaining a possible partial readiness marker.
            const length = Math.max(0, message.length - marker.length + 1)
            process.stdout.write(message.subarray(0, length))
            message = message.subarray(length)
            return
          }
          process.stdout.write(message.subarray(0, index))
          message = message.subarray(index)
          const end = message.indexOf(10, marker.length)
          if (end < 0) {
            if (message.length > marker.length + 6)
              finish(new Error('Invalid native route readiness message'))
            return
          }
          const port = Number(message.subarray(marker.length, end).toString())
          if (!Number.isInteger(port) || port <= 0 || port > 65535) {
            finish(new Error('Invalid native route port'))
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
    this.allWorkers.add(worker)
    child.on('error', (error) =>
      console.error('Native route process error:', error)
    )
    child.once('exit', () => {
      worker.retired = true
      reportGone(worker)
      worker.agent.destroy()
      clearTimeout(worker.killTimer)
      this.allWorkers.delete(worker)
      const pending = this.workers.get(executable)
      pending
        ?.then((current) => {
          if (current === worker && this.workers.get(executable) === pending)
            this.workers.delete(executable)
        })
        .catch(() => {})
    })
    if (this.closed) {
      this.retire(worker)
      throw new Error('Next.js server is closing')
    }
    return worker
  }

  private retire(worker: Worker) {
    worker.retired = true
    reportGone(worker)
    worker.killTimer ??= setTimeout(() => worker.child.kill('SIGKILL'), 21_000)
    worker.killTimer.unref()
    if (worker.active === 0) {
      worker.agent.destroy()
      worker.child.stdin?.end()
    }
  }

  private async getWorker(
    page: string,
    entry: string
  ): Promise<{ worker: Worker; route: string | undefined }> {
    if (this.closed) throw new Error('Next.js server is closing')
    // Development output can change between requests; production output cannot.
    let target = this.dev ? undefined : this.targets.get(entry)
    if (!target) {
      target = this.readTarget(entry)
      if (!this.dev) this.targets.set(entry, target)
    }
    if (target instanceof Promise) {
      const resolved = await target
      if (!this.dev) this.targets.set(entry, resolved)
      target = resolved
    }
    const { executable, route } = target
    if (this.closed) throw new Error('Next.js server is closing')
    if (this.activePages && !this.activePages.has(page)) {
      throw new Error('Native route was removed; retry the request')
    }
    const previous = this.routes.get(page)
    this.routes.set(page, executable)
    let pending = this.workers.get(executable)
    if (!pending) {
      pending = this.start(executable)
      this.workers.set(executable, pending)
      // Dev caches a broken generation until an edit. Production must recover from
      // transient spawn/readiness failures without requiring a server restart.
      pending.catch(() => {
        if (!this.dev && this.workers.get(executable) === pending) {
          this.workers.delete(executable)
        }
      })
    }
    const worker = await pending
    if (worker.retired) throw new Error('Native route process exited')
    if (this.routes.get(page) !== executable) {
      this.retire(worker)
      throw new Error(
        'Native route was superseded during startup; retry the request'
      )
    }
    if (previous && previous !== executable) {
      const old = this.workers.get(previous)
      this.workers.delete(previous)
      old?.then((value) => this.retire(value)).catch(() => {})
    }
    if (workerObserver && !worker.announced.has(page)) {
      worker.announced.add(page)
      workerObserver({
        event: 'worker',
        page,
        address: `127.0.0.1:${worker.port}`,
        tokenHeader: 'x-next-internal-go-token',
        token: worker.token,
      })
    }
    return { worker, route }
  }

  async invoke(
    page: string,
    entry: string,
    req: IncomingMessage,
    res: ServerResponse,
    url: string
  ): Promise<void> {
    const { worker, route } = await this.getWorker(page, entry)
    // Production builds share an executable across routes. Its worker
    // serves the route that the compiler wrote into this route's descriptor.
    if (route === undefined) {
      throw new Error('Native route descriptor is missing its route')
    }
    // Disconnects during descriptor resolution or startup predate the
    // transport listeners below. Do not dispatch those requests to Go.
    if (req.aborted || res.destroyed) return
    worker.active++
    try {
      await proxyNativeRequest(req, res, url, worker, route)
    } finally {
      worker.active--
      if (worker.retired) this.retire(worker)
    }
  }

  async prerender(
    page: string,
    entry: string,
    path: string,
    signal: AbortSignal
  ) {
    const { worker, route } = await this.getWorker(page, entry)
    if (route === undefined) {
      throw new Error('Native route descriptor is missing its route')
    }
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const upstream = request({
        hostname: '127.0.0.1',
        port: worker.port,
        agent: worker.agent,
        method: 'GET',
        path,
        signal,
        headers: {
          [NATIVE_ROUTE_HEADER]: nativeRouteHeaderValue(route),
          'x-next-internal-go-token': worker.token,
        },
      })
      upstream.once('response', resolve)
      upstream.once('error', reject)
      upstream.end()
    })
    const chunks: Buffer[] = []
    for await (const chunk of response) {
      chunks.push(chunk)
    }
    const headers: Record<string, string | string[]> = Object.create(null)
    const connectionHeaders = response.headers.connection
      ?.toLowerCase()
      .split(',')
    for (const [name, values] of Object.entries(distinctHeaders(response))) {
      if (
        HOP_BY_HOP_HEADERS.has(name) ||
        connectionHeaders?.some((value) => value.trim() === name)
      )
        continue
      headers[name] =
        name === 'set-cookie' || values.length > 1 ? values : values[0]
    }
    return {
      body: Buffer.concat(chunks),
      status: response.statusCode ?? 500,
      headers,
    }
  }

  /**
   * Return a response to Next's middleware adapter without finishing the client
   * response. `originalUrl` is the URL before the adapter's proxy.ts
   * normalization: proxy.go applies its own, stricter normalization.
   */
  async invokeMiddleware(
    entry: string,
    req: Request,
    originalUrl: string = req.url,
    rawHeaders: string[] = []
  ): Promise<Response> {
    req.signal.throwIfAborted()
    const { worker } = await this.getWorker('/_middleware', entry)
    req.signal.throwIfAborted()
    const url = new URL(req.url)
    const target = new URL(originalUrl)
    const requestHeaders: IncomingHttpHeaders = Object.fromEntries(req.headers)
    const setCookie = req.headers.getSetCookie()
    if (setCookie.length) requestHeaders['set-cookie'] = setCookie
    const { headers } = prepareNativeRequestHeaders({
      headers: requestHeaders,
      rawHeaders,
    })
    // The adapter clones the body, so its original framing no longer applies.
    delete headers['content-length']
    delete headers.expect
    headers.host = headers.host || url.host
    headers['x-forwarded-proto'] = url.protocol.slice(0, -1)
    headers['x-next-internal-go-token'] = worker.token
    headers['x-next-internal-go-rewrite-host'] = url.host
    // The cloned body has no known length. Node does not default to chunked
    // encoding for every method (including DELETE and OPTIONS).
    if (req.body) headers['transfer-encoding'] = 'chunked'
    worker.active++
    return new Promise<Response>((resolve, reject) => {
      let upstream: ReturnType<typeof request> | undefined
      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        req.signal.removeEventListener('abort', abort)
        worker.active--
        if (worker.retired) this.retire(worker)
      }
      const abort = () => upstream?.destroy(req.signal.reason)
      try {
        const connection = request({
          hostname: '127.0.0.1',
          port: worker.port,
          agent: worker.agent,
          method: req.method,
          // Forward the URL exactly, including an empty query.
          path: target.href.slice(target.origin.length).split('#', 1)[0],
          headers,
        })
        upstream = connection
        req.signal.addEventListener('abort', abort, { once: true })
        if (req.signal.aborted) abort()
        connection.once('error', (error) => {
          finish()
          reject(error)
        })
        connection.once('response', (response) => {
          response.once('close', finish)
          response.once('error', finish)
          response.once('end', finish)
          try {
            const responseHeaders = new Headers()
            for (let i = 0; i < response.rawHeaders.length; i += 2) {
              const name = response.rawHeaders[i]
              if (
                /^(connection|transfer-encoding|keep-alive|content-length|content-encoding)$/i.test(
                  name
                )
              )
                continue
              responseHeaders.append(name, response.rawHeaders[i + 1])
            }
            const status = response.statusCode || 502
            const noBody =
              req.method === 'HEAD' ||
              [204, 205, 304].includes(status) ||
              responseHeaders.has('x-middleware-next') ||
              responseHeaders.has('x-middleware-rewrite') ||
              (status >= 300 && status < 400 && responseHeaders.has('location'))
            if (noBody) response.resume()
            resolve(
              new Response(
                noBody
                  ? null
                  : (Readable.toWeb(
                      decodeMiddlewareBody(response)
                    ) as ReadableStream<Uint8Array>),
                { status, headers: responseHeaders }
              )
            )
          } catch (error) {
            response.destroy()
            finish()
            reject(error)
          }
        })
        if (req.body) {
          const body = Readable.fromWeb(
            req.body as import('stream/web').ReadableStream<Uint8Array>
          )
          body.once('error', (error) => connection.destroy(error))
          connection.once('error', () => body.destroy())
          body.pipe(connection)
        } else {
          connection.end()
        }
      } catch (error) {
        upstream?.destroy()
        finish()
        reject(error)
      }
    })
  }

  reconcile(pages: ReadonlySet<string>) {
    this.activePages = pages
    for (const [page, executable] of this.routes) {
      if (pages.has(page)) continue
      this.routes.delete(page)
      const worker = this.workers.get(executable)
      this.workers.delete(executable)
      worker?.then((value) => this.retire(value)).catch(() => {})
    }
  }

  async close(): Promise<void> {
    this.closed = true
    await Promise.allSettled(this.workers.values())
    await Promise.allSettled(
      [...this.allWorkers].map(async (worker) => {
        worker.retired = true
        worker.agent.destroy()
        worker.child.stdin?.end()
        if (worker.child.exitCode !== null) return
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => worker.child.kill('SIGKILL'), 21_000)
          worker.child.once('exit', () => {
            clearTimeout(timer)
            resolve()
          })
        })
      })
    )
    this.workers.clear()
    this.routes.clear()
    this.targets.clear()
  }
}
