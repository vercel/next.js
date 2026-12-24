import { AsyncLocalStorage } from 'async_hooks'
import { types as utilTypes } from 'util'
import * as React from 'react'

const MAX_PLAIN_VALUE_DEPTH = 512
const BAILOUT = Symbol('next.plainCacheValue.bailout')

// Characters that require JSON string escaping (quotes, backslash, ASCII
// control chars, and UTF-16 surrogates).
// eslint-disable-next-line no-control-regex
const NEEDS_JSON_ESCAPE_RE = /["\\\x00-\x1f\ud800-\udfff]/

function quoteJsonString(value: string): string {
  return NEEDS_JSON_ESCAPE_RE.test(value) ? JSON.stringify(value) : `"${value}"`
}

export type ClonedPlainCacheValue = {
  readonly value: unknown
  readonly needsFlightEscape: boolean
}

export type DecodedPlainFlightValue = {
  readonly value: unknown
}

/**
 * Single-pass deep validation and mutation-isolated cloning for a `"use cache"`
 * return value. Produces the exact JS shape that React Flight's
 * `renderToReadableStream` + `createFromReadableStream` round-trip yields for
 * plain JSON / `undefined` values:
 *
 * - Own `undefined` properties on plain objects are omitted (matching
 *   `createFromReadableStream`'s JSON reviver behavior).
 * - `undefined` slots in arrays are preserved as `undefined`.
 * - Returns `null` on any non-plain value (JSX elements, Client/Server
 *   references, Promises/thenables, `Date`, `Map`, `Set`, `RegExp`, binary
 *   types, class instances, `Object.create(null)`, Proxies, custom or legacy
 *   iterables, getters/setters, `toJSON` hooks, own `__proto__`, shared
 *   references/cycles, `NaN`/`Infinity`/`-0`, `BigInt`, functions, symbols,
 *   deep nesting, or any object tracked in `serverTemporaryReferences` which
 *   Flight encodes as a `$T` identity reference).
 */
function isPrototypePolluted(): boolean {
  return (
    '$$typeof' in Object.prototype ||
    'then' in Object.prototype ||
    'toJSON' in Object.prototype ||
    '@@iterator' in Object.prototype ||
    Symbol.iterator in Object.prototype ||
    Symbol.asyncIterator in Object.prototype ||
    '$$typeof' in Array.prototype ||
    'then' in Array.prototype ||
    'toJSON' in Array.prototype
  )
}

export function tryClonePlainCacheValue(
  value: unknown,
  excludedObjects?: Set<object> | Map<object, string> | WeakMap<object, string>
): ClonedPlainCacheValue | null {
  if (isPrototypePolluted()) {
    return null
  }
  let seen: Set<object> | undefined
  let needsFlightEscape = false

  function clone(val: unknown, depth: number): unknown {
    if (val === null) {
      return null
    }

    switch (typeof val) {
      case 'boolean':
        return val
      case 'string': {
        if (val.length > 0 && val.charCodeAt(0) === 36 /* '$' */) {
          needsFlightEscape = true
        }
        return val
      }
      case 'number': {
        if (!Number.isFinite(val) || (val === 0 && 1 / val < 0)) {
          return BAILOUT
        }
        return val
      }
      case 'undefined': {
        needsFlightEscape = true
        return undefined
      }
      case 'object': {
        if (depth > MAX_PLAIN_VALUE_DEPTH || utilTypes.isProxy(val)) {
          return BAILOUT
        }
        if (excludedObjects !== undefined && excludedObjects.has(val)) {
          return BAILOUT
        }
        if (seen === undefined) {
          seen = new Set()
          seen.add(val)
        } else {
          const prevSize = seen.size
          seen.add(val)
          if (seen.size === prevSize) {
            return BAILOUT
          }
        }

        if (Array.isArray(val)) {
          if (Object.getPrototypeOf(val) !== Array.prototype) {
            return BAILOUT
          }
          if (
            Object.hasOwn(val, '$$typeof') ||
            Object.hasOwn(val, 'then') ||
            Object.hasOwn(val, 'toJSON')
          ) {
            return BAILOUT
          }
          const len = val.length
          const out = new Array(len)
          for (let i = 0; i < len; i++) {
            const descriptor = Object.getOwnPropertyDescriptor(val, i)
            let item: unknown
            if (descriptor === undefined) {
              if (i in val) {
                return BAILOUT
              }
              item = undefined
            } else {
              if (
                descriptor.get !== undefined ||
                descriptor.set !== undefined
              ) {
                return BAILOUT
              }
              item = descriptor.value
            }
            const clonedItem = clone(item, depth + 1)
            if (clonedItem === BAILOUT) {
              return BAILOUT
            }
            out[i] = clonedItem
          }
          return out
        }

        if (Object.getPrototypeOf(val) !== Object.prototype) {
          return BAILOUT
        }
        if (Symbol.iterator in val || Symbol.asyncIterator in val) {
          return BAILOUT
        }

        const record = val as Record<string, unknown>
        const out: Record<string, unknown> = {}
        const keys = Object.getOwnPropertyNames(record)
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i]
          if (
            key === '__proto__' ||
            key === '$$typeof' ||
            key === 'then' ||
            key === 'toJSON' ||
            key === '@@iterator'
          ) {
            return BAILOUT
          }
          const descriptor = Object.getOwnPropertyDescriptor(record, key)
          if (
            descriptor === undefined ||
            descriptor.get !== undefined ||
            descriptor.set !== undefined
          ) {
            return BAILOUT
          }
          if (!descriptor.enumerable) {
            continue
          }
          const propVal = descriptor.value
          if (propVal === undefined) {
            // `createFromReadableStream` omits own `undefined` properties on
            // decoded objects.
            continue
          }
          const clonedItem = clone(propVal, depth + 1)
          if (clonedItem === BAILOUT) {
            return BAILOUT
          }
          out[key] = clonedItem
        }
        return out
      }
      case 'bigint':
      case 'function':
      case 'symbol':
        return BAILOUT
    }
  }

  const cloned = clone(value, 0)
  if (cloned === BAILOUT) {
    return null
  }
  return {
    value: cloned,
    needsFlightEscape,
  }
}

/**
 * Encodes a validated plain value (from `tryClonePlainCacheValue`) into a
 * single React Flight model row (`0:<json>\n`) compatible with
 * `createFromReadableStream`, custom cache handlers, and Resume Data Cache
 * entries.
 */
export function encodePlainFlightRow(
  value: unknown,
  needsFlightEscape: boolean
): string {
  if (!needsFlightEscape) {
    return '0:' + JSON.stringify(value) + '\n'
  }

  function encode(val: unknown): string {
    if (val === null) {
      return 'null'
    }
    switch (typeof val) {
      case 'boolean':
        return val ? 'true' : 'false'
      case 'number':
        return String(val)
      case 'undefined':
        return '"$undefined"'
      case 'string':
        if (val.length > 0 && val.charCodeAt(0) === 36 /* '$' */) {
          return quoteJsonString('$' + val)
        }
        return quoteJsonString(val)
      case 'object': {
        if (Array.isArray(val)) {
          let out = '['
          for (let i = 0; i < val.length; i++) {
            if (i > 0) {
              out += ','
            }
            out += encode(val[i])
          }
          return out + ']'
        }
        const record = val as Record<string, unknown>
        let out = '{'
        let first = true
        for (const key in record) {
          if (!Object.hasOwn(record, key)) {
            continue
          }
          const propVal = record[key]
          if (propVal === undefined) {
            continue
          }
          if (!first) {
            out += ','
          }
          first = false
          out += quoteJsonString(key) + ':' + encode(propVal)
        }
        return out + '}'
      }
      case 'bigint':
      case 'function':
      case 'symbol':
      default:
        throw new Error('Unexpected non-plain value in encodePlainFlightRow')
    }
  }

  return '0:' + encode(value) + '\n'
}

/**
 * Fast-path decoder for single-value plain-JSON React Flight payloads stored
 * in `DefaultCacheHandler`. Recognizes both `0:<json>\n` and the
 * promise-wrapped `0:"$@1"\n1:<json>\n` format emitted by
 * `renderToReadableStream(Promise.resolve(plainValue))`.
 *
 * Returns `null` on multi-row streams, JSX element tuples (`["$", ...]`),
 * binary chunks, or any non-trivial Flight `$` reference (`$1`, `$@`, `$L`,
 * `$T`, `$D`, `$Q`, `$W`, `$NaN`, etc.) so the caller falls back to
 * `createFromReadableStream`.
 */
export function tryDecodePlainFlightBuffer(
  buffer: Buffer
): DecodedPlainFlightValue | null {
  const len = buffer.byteLength
  if (len < 3 || buffer[len - 1] !== 10 /* '\n' */) {
    return null
  }

  const text = buffer.toString('utf8')
  let jsonStart: number
  if (text.startsWith('0:"$@1"\n1:')) {
    jsonStart = 10
  } else if (text.startsWith('0:')) {
    jsonStart = 2
  } else {
    return null
  }

  const end = text.length - 1
  if (text.indexOf('\n', jsonStart) !== end) {
    return null
  }

  const jsonSlice = text.slice(jsonStart, end)
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonSlice)
  } catch {
    return null
  }

  if (jsonSlice.indexOf('$') === -1) {
    return { value: parsed }
  }

  function revive(val: unknown, depth: number): unknown {
    if (depth > MAX_PLAIN_VALUE_DEPTH) {
      return BAILOUT
    }
    if (typeof val === 'string') {
      if (val.length > 0 && val.charCodeAt(0) === 36 /* '$' */) {
        if (val === '$undefined') {
          return undefined
        }
        if (val.length > 1 && val.charCodeAt(1) === 36 /* '$' */) {
          return val.slice(1)
        }
        return BAILOUT
      }
      return val
    }
    if (val === null || typeof val !== 'object') {
      return val
    }
    if (Array.isArray(val)) {
      // React JSX element tuple: ["$", type, key, props]
      if (val.length > 0 && val[0] === '$') {
        return BAILOUT
      }
      for (let i = 0; i < val.length; i++) {
        const revived = revive(val[i], depth + 1)
        if (revived === BAILOUT) {
          return BAILOUT
        }
        val[i] = revived
      }
      return val
    }
    const record = val as Record<string, unknown>
    for (const key in record) {
      if (!Object.hasOwn(record, key)) {
        continue
      }
      if (key === '__proto__') {
        return BAILOUT
      }
      const revived = revive(record[key], depth + 1)
      if (revived === BAILOUT) {
        return BAILOUT
      }
      if (revived === undefined) {
        delete record[key]
      } else {
        record[key] = revived
      }
    }
    return record
  }

  const revived = revive(parsed, 0)
  if (revived === BAILOUT) {
    return null
  }
  return { value: revived }
}

export interface DirectCacheScope {
  cache: Map<Function, unknown> | null
  controller: AbortController | null
  handoffToFlight: boolean
  usedId?: boolean
  idCount?: number
}

const directCacheScopeStorage = new AsyncLocalStorage<DirectCacheScope>()

type ReactAsyncDispatcher = {
  getCacheForType?: (resourceType: () => unknown) => unknown
  cacheSignal?: () => AbortSignal | null
}

type ReactHooksDispatcher = Record<string, unknown>

type ReactServerInternals = {
  A?: ReactAsyncDispatcher | null
  H?: ReactHooksDispatcher | null
  TaintRegistryObjects?: WeakMap<object, string>
  TaintRegistryValues?: Map<string | bigint, unknown>
}

const REACT_MEMO_CACHE_SENTINEL = Symbol.for('react.memo_cache_sentinel')

function unsupportedServerHook(): never {
  throw new Error('This Hook is not supported in Server Components.')
}

function unsupportedServerContext(): never {
  throw new Error('Cannot read a Client Context from a Server Component.')
}

function unsupportedServerRefresh(): never {
  throw new Error('Refreshing the cache is not supported in Server Components.')
}

function createDirectHooksDispatcher(
  scope: DirectCacheScope
): ReactHooksDispatcher {
  return {
    readContext: unsupportedServerContext,
    use(usable: unknown) {
      if (usable !== null && typeof usable === 'object') {
        const thenable = usable as {
          then?: unknown
          status?: string
          value?: unknown
          reason?: unknown
        }
        if (typeof thenable.then === 'function') {
          if (thenable.status === 'fulfilled') {
            return thenable.value
          }
          if (thenable.status === 'rejected') {
            throw thenable.reason
          }
        }
      }
      throw new Error(
        'Cannot suspend inside an async cached function with React.use(); await the promise instead.'
      )
    },
    useCallback<T>(callback: T): T {
      return callback
    },
    useContext: unsupportedServerContext,
    useEffect: unsupportedServerHook,
    useImperativeHandle: unsupportedServerHook,
    useLayoutEffect: unsupportedServerHook,
    useInsertionEffect: unsupportedServerHook,
    useMemo<T>(nextCreate: () => T): T {
      return nextCreate()
    },
    useReducer: unsupportedServerHook,
    useRef: unsupportedServerHook,
    useState: unsupportedServerHook,
    useDebugValue() {},
    useDeferredValue: unsupportedServerHook,
    useTransition: unsupportedServerHook,
    useSyncExternalStore: unsupportedServerHook,
    useId(): string {
      scope.usedId = true
      const id = scope.idCount ?? 1
      scope.idCount = id + 1
      return '_S_' + id.toString(32) + '_'
    },
    useHostTransitionStatus: unsupportedServerHook,
    useFormState: unsupportedServerHook,
    useActionState: unsupportedServerHook,
    useOptimistic: unsupportedServerHook,
    useMemoCache(size: number) {
      const data = new Array<unknown>(size)
      for (let i = 0; i < size; i++) {
        data[i] = REACT_MEMO_CACHE_SENTINEL
      }
      return data
    },
    useCacheRefresh() {
      return unsupportedServerRefresh
    },
    useEffectEvent: unsupportedServerHook,
  }
}

const PATCHED_DISPATCHER = Symbol('next.useCache.directCacheDispatcher')
let cachedPatchedDispatcher: ReactAsyncDispatcher | null = null

function getReactServerInternals(): ReactServerInternals | undefined {
  return (
    React as unknown as {
      __SERVER_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: ReactServerInternals
    }
  ).__SERVER_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
}

/**
 * Returns `true` when React's taint registry has active tainted values, in
 * which case we fall back to React Flight so taint checks run identically.
 */
export function hasActiveReactTaints(): boolean {
  const internals = getReactServerInternals()
  if (internals === undefined) {
    return false
  }
  // `TaintRegistryObjects` is a WeakMap (cannot be sized); in non-experimental
  // builds `enableTaint` is false so neither registry is used. When
  // `__NEXT_EXPERIMENTAL_REACT` is enabled we conservatively check
  // `TaintRegistryValues.size` and bail out whenever experimental taint is
  // enabled at all so object tainting is never bypassed.
  if (process.env.__NEXT_EXPERIMENTAL_REACT) {
    return true
  }
  return (
    internals.TaintRegistryValues !== undefined &&
    internals.TaintRegistryValues.size > 0
  )
}

/**
 * Installs a lightweight AsyncLocalStorage-scoped hook on React's
 * `DefaultAsyncDispatcher` (preserving the exact object identity of
 * `ReactSharedInternals.A`) so `React.cache()` and `React.cacheSignal()` work
 * with full per-invocation isolation when a `"use cache"` function executes on
 * the direct plain-JSON fast path without creating a Flight `Request`.
 *
 * Returns `true` if direct cache scope isolation is ready (either hooked or no
 * React async dispatcher is installed).
 */
export function ensureDirectCacheScopeDispatcher(): boolean {
  const internals = getReactServerInternals()
  if (internals === undefined) {
    return false
  }
  const dispatcher = internals.A
  if (dispatcher === null || dispatcher === undefined) {
    // No Flight renderer dispatcher has been initialized yet (e.g. a cold
    // Route Handler before any RSC render). Fall back to React Flight once so
    // React installs `DefaultAsyncDispatcher` and `React.cache()` /
    // `React.cacheSignal()` keep working identically on the first call.
    return false
  }
  if (
    dispatcher === cachedPatchedDispatcher ||
    (dispatcher as Record<symbol, unknown>)[PATCHED_DISPATCHER] === true
  ) {
    cachedPatchedDispatcher = dispatcher
    return true
  }
  const origGetCacheForType = dispatcher.getCacheForType
  const origCacheSignal = dispatcher.cacheSignal
  if (
    typeof origGetCacheForType !== 'function' ||
    typeof origCacheSignal !== 'function'
  ) {
    return false
  }
  const descGet = Object.getOwnPropertyDescriptor(dispatcher, 'getCacheForType')
  const descSig = Object.getOwnPropertyDescriptor(dispatcher, 'cacheSignal')
  if (!descGet?.writable || !descSig?.writable) {
    return false
  }

  dispatcher.getCacheForType = function getCacheForType(resourceType) {
    const scope = directCacheScopeStorage.getStore()
    if (
      scope !== undefined &&
      (scope.handoffToFlight || origCacheSignal() === null)
    ) {
      let cache = scope.cache
      if (cache === null) {
        cache = new Map()
        scope.cache = cache
      }
      let entry = cache.get(resourceType)
      if (entry === undefined) {
        entry = resourceType()
        cache.set(resourceType, entry)
      }
      return entry
    }
    return origGetCacheForType(resourceType)
  }

  dispatcher.cacheSignal = function cacheSignal() {
    const scope = directCacheScopeStorage.getStore()
    if (scope !== undefined && origCacheSignal() === null) {
      let controller = scope.controller
      if (controller === null) {
        controller = new AbortController()
        scope.controller = controller
      }
      return controller.signal
    }
    return origCacheSignal()
  }

  Object.defineProperty(dispatcher, PATCHED_DISPATCHER, {
    value: true,
    enumerable: false,
  })
  cachedPatchedDispatcher = dispatcher
  return true
}

function applyFnWithDirectHooks<T>(
  scope: DirectCacheScope,
  fn: (...args: unknown[]) => T,
  args: unknown[]
): T {
  const internals = getReactServerInternals()
  if (internals === undefined) {
    return fn(...args)
  }
  const prevH = internals.H
  internals.H = createDirectHooksDispatcher(scope)
  try {
    return fn(...args)
  } finally {
    internals.H = prevH
  }
}

export function runInDirectCacheScope<T>(
  scope: DirectCacheScope,
  fn: () => T
): T {
  return directCacheScopeStorage.run(scope, fn)
}

export function invokeInDirectCacheScope<T>(
  scope: DirectCacheScope,
  fn: (...args: unknown[]) => T,
  args: unknown[]
): T {
  return directCacheScopeStorage.run(
    scope,
    applyFnWithDirectHooks,
    scope,
    fn,
    args
  )
}

export function abortDirectCacheScope(scope: DirectCacheScope): void {
  if (scope.controller !== null && !scope.handoffToFlight) {
    scope.controller.abort(
      new Error(
        'This render completed successfully. All cacheSignals are now aborted to allow clean up of any unused resources.'
      )
    )
  }
}
