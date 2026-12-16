import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { ScriptTarget, transpile } from 'typescript'

// The DOM backend is concatenated into the browser runtime, not an importable
// module. Evaluate that source with controlled DOM events and a retry clock.
const code = transpile(
  readFileSync(
    join(
      __dirname,
      '../../turbopack/crates/turbopack-ecmascript-runtime/js/src/browser/runtime/dom/runtime-backend-dom.ts'
    ),
    'utf8'
  ),
  { target: ScriptTarget.ES2022 }
)

function createBackend(document?: object) {
  const timers: Array<() => void> = []
  const backend: {
    loadChunkCached: (
      sourceType: number,
      url: string,
      resolveOnLoad?: boolean
    ) => Promise<void>
    registerChunk: (chunk: string) => Promise<void>
  } = runInNewContext(`${code}\nBACKEND`, {
    document,
    URL,
    DOMException,
    SourceType: { Runtime: 0 },
    getPathFromScript: (chunk: string) => chunk,
    getUrlFromScript: (chunk: string) => chunk,
    isCss: (url: string) => url.endsWith('.css'),
    isJs: (url: string) => url.endsWith('.js'),
    CROSS_ORIGIN: null,
    CHUNK_LOAD_RETRY_MAX_JITTER_MS: 0,
    CHUNK_LOAD_RETRY_BASE_DELAY_MS: 1,
    CHUNK_LOAD_RETRY_MAX_ATTEMPTS: 1,
    setTimeout: (callback: () => void) => timers.push(callback),
  })
  return { backend, timers }
}

function scriptTag(src: string) {
  const listeners = new Map<string, () => void>()
  return {
    getAttribute: () => src,
    addEventListener: (event: string, listener: () => void) =>
      listeners.set(event, listener),
    fire: (event: string) => listeners.get(event)?.(),
    remove: () => {},
  }
}

describe('turbopack DOM chunk loader', () => {
  it('rejects each attempt after a synchronous worker failure', async () => {
    const { backend } = createBackend()
    const load = () =>
      Promise.resolve().then(() =>
        backend.loadChunkCached(1, '/remote.js', true)
      )
    // Scheduling both calls first also reaches the cached resolver on regression.
    const loads = [load(), load()]
    await expect(loads[0]).rejects.toThrow(
      'chunk loading is not supported in module workers'
    )
    // This is a synchronous error, so no timer or registration event is needed.
    await expect(
      Promise.race([loads[1], new Promise((resolve) => setImmediate(resolve))])
    ).rejects.toThrow('chunk loading is not supported in module workers')
  })

  it('retries an ordinary chunk when a sibling script loads without registering', async () => {
    const scripts = [scriptTag('/chunk.js'), scriptTag('/chunk.js')]
    const appendChild = jest.fn()
    const { backend, timers } = createBackend({
      head: { getElementsByTagName: () => scripts, appendChild },
      createElement: () => ({ remove: () => {} }),
    })
    const registration = backend.loadChunkCached(1, '/chunk.js')
    const registered = jest.fn()
    void registration.then(registered)
    scripts[0].fire('load')
    scripts[1].fire('error')
    scripts.length = 0
    expect(timers).toHaveLength(1)
    timers.shift()!()
    expect(appendChild).toHaveBeenCalledTimes(1)
    await Promise.resolve()
    expect(registered).not.toHaveBeenCalled()
    await backend.registerChunk('/chunk.js')
    await expect(registration).resolves.toBeUndefined()
  })

  it('completes an external script on load without waiting for registration', async () => {
    const script = scriptTag('/remote.js')
    const appendChild = jest.fn()
    const { backend, timers } = createBackend({
      baseURI: 'http://localhost/',
      head: { getElementsByTagName: () => [script], appendChild },
    })
    const load = backend.loadChunkCached(1, '/remote.js', true)
    script.fire('load')
    await expect(load).resolves.toBeUndefined()
    expect(appendChild).not.toHaveBeenCalled()
    expect(timers).toHaveLength(0)
  })
})
