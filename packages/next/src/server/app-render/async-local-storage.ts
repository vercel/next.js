import type { AsyncLocalStorage, AsyncResource } from 'async_hooks'

const sharedAsyncLocalStorageNotAvailableError = new Error(
  'Invariant: AsyncLocalStorage accessed in runtime where it is not available'
)

class FakeAsyncLocalStorage<
  Store extends {},
> implements AsyncLocalStorage<Store> {
  disable(): void {
    throw sharedAsyncLocalStorageNotAvailableError
  }

  getStore(): Store | undefined {
    // This fake implementation of AsyncLocalStorage always returns `undefined`.
    return undefined
  }

  run<R>(): R {
    throw sharedAsyncLocalStorageNotAvailableError
  }

  exit<R>(): R {
    throw sharedAsyncLocalStorageNotAvailableError
  }

  enterWith(): void {
    throw sharedAsyncLocalStorageNotAvailableError
  }

  static bind<T>(fn: T): T {
    return fn
  }
}

// Read on use: modules that load before node-environment installs the global
// must still get real storages once it exists.
function getGlobalAsyncLocalStorage(): typeof AsyncLocalStorage | undefined {
  return (
    globalThis as typeof globalThis & {
      AsyncLocalStorage?: typeof AsyncLocalStorage
    }
  ).AsyncLocalStorage
}

export function createAsyncLocalStorage<
  Store extends {},
>(): AsyncLocalStorage<Store> {
  const GlobalAsyncLocalStorage = getGlobalAsyncLocalStorage()
  if (GlobalAsyncLocalStorage) {
    return new GlobalAsyncLocalStorage<Store>()
  }
  return new FakeAsyncLocalStorage()
}

/**
 * Returns the storage registered under `name`, and creates it on first use.
 *
 * These storages must be singletons within a realm. A store that is entered
 * through one reference to a storage must be readable through every other
 * reference to it. If it is not, code that runs inside the scope sees no store
 * at all. Module identity does not guarantee this. A realm can evaluate the
 * same `next` file more than once if the package is reachable through more than
 * one path, and then each evaluation creates a storage of its own. A global
 * symbol keeps the singleton intact for any number of copies. Worker threads
 * and edge sandboxes still get separate storages, because each of them has its
 * own `globalThis`.
 *
 * Module identity broke this way in `next dev`. A bug in Node's
 * `fs.realpathSync` can return a path with its symlinks unresolved, and the
 * module loader keys the module cache on that path. On a pnpm install it then
 * resolves `next/dist/...` through the `node_modules/next` symlink instead of
 * the real path, so the file is evaluated a second time. See
 * https://github.com/nodejs/node/pull/65113. Node versions without that fix
 * stay affected.
 *
 * The key includes the Next.js version, so two different versions of Next.js in
 * the same realm keep separate storages. Their store shapes might not be
 * compatible.
 */
const COMBINED_SLOT_NAMES = new Set([
  'action-async-storage',
  'work-async-storage',
  'work-unit-async-storage',
])

type CombinedRequestFrame = {
  'action-async-storage'?: unknown
  'work-async-storage'?: unknown
  'work-unit-async-storage'?: unknown
}

type CombinedSlotsState = {
  slots: Map<keyof CombinedRequestFrame, SlottedAsyncLocalStorage<any>>
  anyDisabled: boolean
}

let cachedCombinedAls: AsyncLocalStorage<CombinedRequestFrame> | undefined
let cachedCombinedSlotsState: CombinedSlotsState | undefined

function getOrCreateCombinedAls(): AsyncLocalStorage<CombinedRequestFrame> {
  if (cachedCombinedAls !== undefined) {
    return cachedCombinedAls
  }
  const key = Symbol.for(
    `@next/combined-request-als@${process.env.__NEXT_VERSION}`
  )
  const globalStore = globalThis as typeof globalThis & {
    [key: symbol]: AsyncLocalStorage<CombinedRequestFrame> | undefined
  }
  return (cachedCombinedAls = globalStore[key] ??=
    createAsyncLocalStorage<CombinedRequestFrame>())
}

function getOrCreateCombinedSlotsState(): CombinedSlotsState {
  if (cachedCombinedSlotsState !== undefined) {
    return cachedCombinedSlotsState
  }
  const key = Symbol.for(
    `@next/combined-request-als-slots@${process.env.__NEXT_VERSION}`
  )
  const globalStore = globalThis as typeof globalThis & {
    [key: symbol]:
      | Map<keyof CombinedRequestFrame, SlottedAsyncLocalStorage<any>>
      | CombinedSlotsState
      | undefined
  }
  const existing = globalStore[key]
  if (existing) {
    if (existing instanceof Map) {
      const state: CombinedSlotsState = { slots: existing, anyDisabled: true }
      globalStore[key] = state
      return (cachedCombinedSlotsState = state)
    }
    return (cachedCombinedSlotsState = existing)
  }
  const state: CombinedSlotsState = { slots: new Map(), anyDisabled: false }
  globalStore[key] = state
  return (cachedCombinedSlotsState = state)
}

class SlottedAsyncLocalStorage<
  Store extends {},
> implements AsyncLocalStorage<Store> {
  private disabled = false

  constructor(
    private readonly backing: AsyncLocalStorage<CombinedRequestFrame>,
    private readonly slot: keyof CombinedRequestFrame,
    private readonly state: CombinedSlotsState
  ) {}

  enable(): void {
    this.disabled = false
  }

  disable(): void {
    this.disabled = true
    this.state.anyDisabled = true
  }

  getStore(): Store | undefined {
    if (this.disabled) return undefined
    const frame = this.backing.getStore()
    return frame ? (frame[this.slot] as Store | undefined) : undefined
  }

  run<R, TArgs extends any[]>(
    store: Store,
    callback: (...args: TArgs) => R,
    ...args: TArgs
  ): R {
    this.disabled = false
    const current = this.backing.getStore()
    const next: CombinedRequestFrame = current
      ? { ...current, [this.slot]: store }
      : { [this.slot]: store }
    return this.backing.run(next, callback, ...args)
  }

  exit<R, TArgs extends any[]>(
    callback: (...args: TArgs) => R,
    ...args: TArgs
  ): R {
    if (this.disabled) return callback(...args)
    const current = this.backing.getStore()
    if (!current || current[this.slot] === undefined) {
      return callback(...args)
    }
    const next: CombinedRequestFrame = { ...current, [this.slot]: undefined }
    return this.backing.run(next, callback, ...args)
  }

  enterWith(store: Store): void {
    this.disabled = false
    const current = this.backing.getStore()
    const next: CombinedRequestFrame = current
      ? { ...current, [this.slot]: store }
      : { [this.slot]: store }
    this.backing.enterWith(next)
  }
}

export function runWithRequestStores<R>(
  actionStore: unknown,
  workUnitStore: unknown,
  workStore: unknown,
  callback: () => R
): R {
  const slotsState = getOrCreateCombinedSlotsState()
  if (slotsState.anyDisabled) {
    for (const slotted of slotsState.slots.values()) {
      slotted.enable()
    }
    slotsState.anyDisabled = false
  }
  const backing = getOrCreateCombinedAls()
  return backing.run(
    {
      'action-async-storage': actionStore,
      'work-unit-async-storage': workUnitStore,
      'work-async-storage': workStore,
    },
    callback
  )
}

export function getOrCreateGlobalAsyncLocalStorage<Store extends {}>(
  name: string
): AsyncLocalStorage<Store> {
  const key = Symbol.for(`@next/${name}@${process.env.__NEXT_VERSION}`)

  const globalStore = globalThis as typeof globalThis & {
    [key: symbol]: AsyncLocalStorage<Store> | undefined
  }

  if (globalStore[key]) {
    return globalStore[key]!
  }

  if (COMBINED_SLOT_NAMES.has(name)) {
    const slotName = name as keyof CombinedRequestFrame
    const slotsState = getOrCreateCombinedSlotsState()
    const slotted = new SlottedAsyncLocalStorage<Store>(
      getOrCreateCombinedAls(),
      slotName,
      slotsState
    )
    slotsState.slots.set(slotName, slotted)
    globalStore[key] = slotted
    return slotted
  }

  return (globalStore[key] = createAsyncLocalStorage<Store>())
}

const NODE_ASYNC_HOOKS_SYMBOL = Symbol.for('@next/node-async-hooks')

type NodeAsyncHooksEntry = {
  AsyncLocalStorage: typeof AsyncLocalStorage
  AsyncResource: typeof AsyncResource
}

let cachedNodeAsyncHooksEntry: NodeAsyncHooksEntry | undefined

// Reuse Node's AsyncResource directly when node-environment-baseline registered
// it for the active AsyncLocalStorage, avoiding AsyncResource.bind()'s
// per-call Object.defineProperties overhead and Node 20–24 accessor retention.
function getFastAsyncResource(
  GlobalAsyncLocalStorage: typeof AsyncLocalStorage
): typeof AsyncResource | undefined {
  const entry =
    cachedNodeAsyncHooksEntry ??
    (cachedNodeAsyncHooksEntry = (
      globalThis as typeof globalThis & {
        [NODE_ASYNC_HOOKS_SYMBOL]?: NodeAsyncHooksEntry
      }
    )[NODE_ASYNC_HOOKS_SYMBOL])
  return entry && entry.AsyncLocalStorage === GlobalAsyncLocalStorage
    ? entry.AsyncResource
    : undefined
}

export type CapturedAsyncContext =
  | AsyncResource
  | (<R, TArgs extends any[]>(fn: (...args: TArgs) => R, ...args: TArgs) => R)

export function captureAsyncContext(): CapturedAsyncContext {
  const GlobalAsyncLocalStorage = getGlobalAsyncLocalStorage()
  if (GlobalAsyncLocalStorage) {
    const FastAsyncResource = getFastAsyncResource(GlobalAsyncLocalStorage)
    if (FastAsyncResource) {
      return new FastAsyncResource('bound-anonymous-fn')
    }
    return GlobalAsyncLocalStorage.snapshot()
  }
  return function (fn: any, ...args: any[]) {
    return fn(...args)
  }
}

export function runInCapturedAsyncContext<R>(
  captured: CapturedAsyncContext,
  fn: () => R
): R {
  if (typeof captured === 'function') {
    return captured(fn)
  }
  return captured.runInAsyncScope(fn)
}

export function bindSnapshot<T extends (...args: any[]) => any>(
  // WARNING: Don't pass a named function to this argument! See: https://github.com/facebook/react/pull/34911
  fn: T
): T {
  const GlobalAsyncLocalStorage = getGlobalAsyncLocalStorage()
  if (GlobalAsyncLocalStorage) {
    if (typeof fn === 'function') {
      const FastAsyncResource = getFastAsyncResource(GlobalAsyncLocalStorage)
      if (FastAsyncResource) {
        const resource = new FastAsyncResource(fn.name || 'bound-anonymous-fn')
        return function (this: unknown, ...args: unknown[]) {
          return resource.runInAsyncScope(fn, this, ...args)
        } as T
      }
    }
    return GlobalAsyncLocalStorage.bind(fn)
  }
  return FakeAsyncLocalStorage.bind(fn)
}

export function createSnapshot(): <R, TArgs extends any[]>(
  fn: (...args: TArgs) => R,
  ...args: TArgs
) => R {
  const GlobalAsyncLocalStorage = getGlobalAsyncLocalStorage()
  if (GlobalAsyncLocalStorage) {
    const FastAsyncResource = getFastAsyncResource(GlobalAsyncLocalStorage)
    if (FastAsyncResource) {
      const resource = new FastAsyncResource('bound-anonymous-fn')
      return function <R, TArgs extends any[]>(
        fn: (...args: TArgs) => R,
        ...args: TArgs
      ): R {
        return resource.runInAsyncScope(fn, undefined, ...args)
      }
    }
    return GlobalAsyncLocalStorage.snapshot()
  }
  return function (fn: any, ...args: any[]) {
    return fn(...args)
  }
}
