import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { ScriptTarget, transpileModule } from 'typescript'

// Run the real concatenated DOM backends with controlled script events, so
// HMR unload and the late network error can be delivered in a fixed order.
const runtimeDir = join(
  __dirname,
  '../../turbopack/crates/turbopack-ecmascript-runtime/js/src/browser/runtime/dom'
)
const runtime = [
  'runtime-backend-dom.ts',
  'dev-backend-dom.ts',
  'external-script-loader.ts',
]
  .map(
    (file) =>
      transpileModule(readFileSync(join(runtimeDir, file), 'utf8'), {
        compilerOptions: { target: ScriptTarget.ES2022 },
      }).outputText
  )
  .join('\n')

type Script = {
  src?: string
  onerror?: () => void
  getAttribute(name: string): string | null
  remove(): void
}

const chunk = '/_next/static/chunks/late.js'

function setup(supportModuleFederation: boolean) {
  const scripts: Script[] = []
  const retry = jest.fn()
  const { load, register, unload } = runInNewContext(
    `${runtime}\n;({
      load: (url) => BACKEND.loadChunkCached(SourceType.Parent, url),
      register: (url) => BACKEND.registerChunk(url),
      unload: DEV_BACKEND.unloadChunk,
    })`,
    {
      SUPPORT_MODULE_FEDERATION: supportModuleFederation,
      SUPPORT_WORKER_RUNTIME: false,
      SUPPORT_CSS_CHUNK_LOADER: false,
      CHUNK_LOAD_RETRY_MAX_ATTEMPTS: 1,
      CHUNK_LOAD_RETRY_BASE_DELAY_MS: 1,
      CHUNK_LOAD_RETRY_MAX_JITTER_MS: 0,
      CROSS_ORIGIN: undefined,
      SourceType: { Runtime: 0, Parent: 1 },
      setTimeout: retry,
      document: {
        createElement(): Script {
          return {
            getAttribute(name) {
              return name === 'src' ? (this.src ?? null) : null
            },
            remove() {
              const index = scripts.indexOf(this)
              if (index !== -1) scripts.splice(index, 1)
            },
          }
        },
        head: {
          getElementsByTagName: () => scripts,
          appendChild: (script: Script) => scripts.push(script),
        },
      },
      getPathFromScript: (url: string) => url,
      getUrlFromScript: (url: string) => url,
      isJs: (url: string) => url.endsWith('.js'),
      isCss: () => false,
    }
  ) as {
    load(url: string): Promise<void>
    register(url: string): Promise<void>
    unload(url: string): void
  }
  return { load, register, unload, scripts, retry }
}

function track(promise: Promise<void>) {
  let outcome = 'pending'
  void promise.then(
    () => (outcome = 'resolved'),
    () => (outcome = 'rejected')
  )
  return () => outcome
}

describe.each([false, true])('DOM chunk loading with federation=%s', (flag) => {
  it.each([false, true])(
    'rejects an unloaded request on error (replacement=%s)',
    async (replace) => {
      const { load, register, unload, scripts, retry } = setup(flag)
      const original = load(chunk)
      const outcome = track(original)
      const fail = scripts[0].onerror!
      unload(chunk)
      const replacement = replace ? load(chunk) : undefined
      const replacementOutcome = replacement && track(replacement)

      fail()
      await Promise.resolve()
      expect(outcome()).toBe('rejected')
      expect(retry).not.toHaveBeenCalled()

      if (replacement) {
        expect(replacement).not.toBe(original)
        expect(load(chunk)).toBe(replacement)
        expect(replacementOutcome?.()).toBe('pending')
        await register(chunk)
        expect(replacementOutcome?.()).toBe('resolved')
      }
    }
  )

  it('ignores a late error after registration', async () => {
    const { load, register, scripts, retry } = setup(flag)
    const original = load(chunk)
    const outcome = track(original)
    const fail = scripts[0].onerror!
    await register(chunk)
    fail()

    expect(outcome()).toBe('resolved')
    expect(load(chunk)).toBe(original)
    expect(retry).not.toHaveBeenCalled()
  })
})
