// A small emulation of a browser page and its workers, to run the browser build of a test in
// Node.js. A test with `"browser": true` in its `options.json` gets `input/page.js` built for the
// browser into `output/browser/`, and loads it with `loadPage(import.meta.url)`.
//
// Only what Turbopack's browser runtime, its `createWorker` helper and the worker bootstrap need is
// emulated, so that they run unmodified:
//
// - The page and every worker run in a realm of their own (a `vm` context), so module factories
//   are not shared between them, like in a browser.
// - The page loads its initial chunks (listed in `page.json`) like `<script>` tags in the HTML
//   would. It has no `document` and no `importScripts`, so it can't load chunks on demand.
// - Workers load scripts with a synchronous `importScripts`, get their bootstrap params from
//   `location`, and talk to their creator with `postMessage` / `onmessage`.
// - A `SharedWorker` instance is identified by its URL and name. Every `new SharedWorker()` gets a
//   port of its own, which is passed to the instance's `onconnect`. Unlike in browsers, dedicated
//   workers can create shared workers too.
//
// Scripts are loaded from `http://localhost/`, which maps to `output/browser/`.
//
// The page records the messages from workers (`Page#messages`) and the errors workers throw
// (`Page#errors`). Pass a `name` in the worker options to tell workers apart: it is also the
// worker's `self.name`.

const fs = require('fs')
const path = require('path')
const vm = require('vm')
const { fileURLToPath } = require('url')

const ORIGIN = 'http://localhost'
// Guards against workers that keep spawning workers.
const MAX_WORKERS = 50
// Below jest's default test timeout, so that a timed out wait reports what was received.
const DEFAULT_TIMEOUT = 3000

/**
 * Loads the browser build of the test whose `import.meta.url` is `testUrl`, and runs its initial
 * chunks in an emulated page.
 */
export function loadPage(testUrl) {
  const outputDir = path.join(
    path.dirname(fileURLToPath(testUrl)),
    '..',
    'output',
    'browser'
  )
  const { chunks } = JSON.parse(
    fs.readFileSync(path.join(outputDir, 'page.json'), 'utf8')
  )
  const page = new Page(outputDir)
  for (const chunk of chunks) {
    page.scope.runScript(new URL(chunk, `${ORIGIN}/`).href)
  }
  return page
}

class Page {
  constructor(outputDir) {
    this.outputDir = outputDir
    /**
     * The messages from workers, recorded when they are delivered: `{ from, data }` for a message
     * from a dedicated worker to its creator, `{ from, to, data }` for a message from a shared
     * worker to a client's port. `from` and `to` are worker names, or `'page'`.
     */
    this.messages = []
    /** Errors thrown in workers. */
    this.errors = []
    /** The number of instances of each shared worker, by name. */
    this.sharedWorkerInstances = new Map()
    this.workerCount = 0
    this.sharedWorkers = new Map()
    this.waiters = new Set()
    this.scope = new Scope(this, 'page', 'page', `${ORIGIN}/`)
  }

  /**
   * Waits until a message matching `filter` (an object of expected `from` / `to` values) was
   * delivered, and returns its data. Rejects when a worker throws, or after `timeout` ms.
   */
  waitForMessage(filter, timeout = DEFAULT_TIMEOUT) {
    const matches = (message) =>
      Object.entries(filter).every(([key, value]) => message[key] === value)
    return new Promise((resolve, reject) => {
      const found = this.messages.find(matches)
      if (found) {
        resolve(found.data)
        return
      }
      if (this.errors.length > 0) {
        reject(this.errors[0])
        return
      }
      const waiter = {
        onMessage: (message) => {
          if (matches(message)) {
            done()
            resolve(message.data)
          }
        },
        onError: (error) => {
          done()
          reject(error)
        },
      }
      const timer = setTimeout(() => {
        done()
        reject(
          new Error(
            `Timed out waiting for a message matching ${JSON.stringify(filter)}. ` +
              `Messages: ${JSON.stringify(this.messages)}`
          )
        )
      }, timeout)
      const done = () => {
        clearTimeout(timer)
        this.waiters.delete(waiter)
      }
      this.waiters.add(waiter)
    })
  }

  recordMessage(message) {
    this.messages.push(message)
    for (const waiter of [...this.waiters]) waiter.onMessage(message)
  }

  recordError(error) {
    this.errors.push(error)
    for (const waiter of [...this.waiters]) waiter.onError(error)
  }
}

/** A realm: the page, a dedicated worker or a shared worker. */
class Scope {
  constructor(page, kind, name, href) {
    this.page = page
    this.name = name

    const scope = this
    this.global = {
      console,
      setTimeout,
      clearTimeout,
      queueMicrotask,
      URL,
      URLSearchParams,
      location: new URL(href),
      Worker: function Worker(url, options) {
        return createWorker(scope, url, options)
      },
      SharedWorker: function SharedWorker(url, options) {
        return createSharedWorker(scope, url, options)
      },
    }
    this.context = vm.createContext(this.global)
    vm.runInContext('globalThis.self = globalThis', this.context)

    if (kind !== 'page') {
      this.global.name = name
      this.global.importScripts = (...urls) => {
        for (const url of urls) scope.runScript(url)
      }
      vm.runInContext(
        `globalThis.WorkerGlobalScope = class WorkerGlobalScope {
          static [Symbol.hasInstance](value) {
            return value === globalThis
          }
        }`,
        this.context
      )
    }
  }

  /** Runs the script at `url`, which must be same-origin and inside `output/browser/`. */
  runScript(url) {
    const { origin, pathname } = new URL(url, this.global.location.href)
    if (origin !== ORIGIN) {
      throw new Error(`Refusing to load a script from ${origin}`)
    }
    const file = path.join(this.page.outputDir, decodeURIComponent(pathname))
    if (!file.startsWith(this.page.outputDir + path.sep)) {
      throw new Error(`Refusing to load a script outside of the output: ${url}`)
    }
    const code = fs.readFileSync(file, 'utf8')
    vm.runInContext(code, this.context, { filename: file })
  }

  /** Calls the scope's `on<type>` handler, recording what it throws or its promise rejects. */
  dispatch(type, event) {
    const handler = this.global[`on${type}`]
    if (typeof handler === 'function') this.run(() => handler(event))
  }

  run(fn) {
    try {
      const result = fn()
      if (result && typeof result.then === 'function') {
        result.then(undefined, (error) => this.page.recordError(error))
      }
    } catch (error) {
      this.page.recordError(error)
    }
  }

  /**
   * Runs the worker script in a new task, then calls `ready` in a later one: the entry module is
   * evaluated asynchronously after its chunks registered, like in a browser.
   */
  start(ready) {
    setImmediate(() => {
      this.run(() => this.runScript(this.global.location.href))
      setImmediate(ready)
    })
  }
}

function spawnScope(creator, kind, url, options) {
  const page = creator.page
  if (++page.workerCount > MAX_WORKERS) {
    throw new Error(`More than ${MAX_WORKERS} workers were started`)
  }
  const href = new URL(url, creator.global.location.href).href
  return new Scope(page, kind, options?.name ?? '', href)
}

function createWorker(creator, url, options) {
  const worker = spawnScope(creator, 'worker', url, options)
  const handle = { onmessage: null }

  // Messages from the creator are delivered once the worker's entry module ran.
  let ready = false
  const pending = []
  handle.postMessage = (data) => {
    const event = { data: structuredClone(data) }
    if (ready) {
      setImmediate(() => worker.dispatch('message', event))
    } else {
      pending.push(event)
    }
  }

  worker.global.postMessage = (data) => {
    const event = { data: structuredClone(data) }
    setImmediate(() => {
      creator.page.recordMessage({ from: worker.name, data: event.data })
      handle.onmessage?.(event)
    })
  }

  worker.start(() => {
    ready = true
    for (const event of pending) worker.dispatch('message', event)
  })

  return handle
}

function createSharedWorker(creator, url, options) {
  const page = creator.page
  const name = options?.name ?? ''
  const key = `${new URL(url, creator.global.location.href).href}\0${name}`

  let instance = page.sharedWorkers.get(key)
  if (!instance) {
    const scope = spawnScope(creator, 'shared-worker', url, options)
    instance = { scope, ready: false, connections: [] }
    page.sharedWorkers.set(key, instance)
    page.sharedWorkerInstances.set(
      name,
      (page.sharedWorkerInstances.get(name) ?? 0) + 1
    )
    scope.start(() => {
      instance.ready = true
      for (const connect of instance.connections) connect()
    })
  }

  // The client's port only receives, and the shared worker's port only sends: that's all the
  // fixtures need. Like in a browser, the client's port holds messages until it is started.
  const clientPort = {
    started: false,
    queue: [],
    onmessage: null,
    start() {
      this.started = true
      for (const event of this.queue.splice(0)) this.deliver(event)
    },
    deliver(event) {
      setImmediate(() => {
        page.recordMessage({ from: name, to: creator.name, data: event.data })
        this.onmessage?.(event)
      })
    },
  }
  const workerPort = {
    postMessage(data) {
      const event = { data: structuredClone(data) }
      if (clientPort.started) {
        clientPort.deliver(event)
      } else {
        clientPort.queue.push(event)
      }
    },
  }

  const connect = () =>
    instance.scope.dispatch('connect', { data: '', ports: [workerPort] })
  if (instance.ready) {
    setImmediate(connect)
  } else {
    instance.connections.push(connect)
  }

  return { port: clientPort }
}
