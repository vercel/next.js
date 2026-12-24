import { types as utilTypes } from 'util'

export type PlainEncodedCacheKey = {
  readonly encoded: string
  readonly needsRevive: boolean
}

// Characters that require JSON string escaping (quotes, backslash, ASCII
// control chars, and UTF-16 surrogates where lone surrogates must be escaped).
// eslint-disable-next-line no-control-regex
const NEEDS_JSON_ESCAPE_RE = /["\\\x00-\x1f\ud800-\udfff]/

function quoteJsonString(value: string): string {
  return NEEDS_JSON_ESCAPE_RE.test(value) ? JSON.stringify(value) : `"${value}"`
}

// Bail out before deep recursion can overflow the JS stack (React's encodeReply
// handles deeper graphs iteratively / with shallower frames).
const MAX_PLAIN_CACHE_KEY_DEPTH = 512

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

function stringifyValidatedPlainKey(value: unknown): string {
  if (value === null) {
    return 'null'
  }
  switch (typeof value) {
    case 'string':
      if (value.length > 0 && value.charCodeAt(0) === 36 /* '$' */) {
        return quoteJsonString('$' + value)
      }
      return quoteJsonString(value)
    case 'number':
      return String(value)
    case 'boolean':
      return value ? 'true' : 'false'
    case 'undefined':
      return '"$undefined"'
    case 'object': {
      if (Array.isArray(value)) {
        const len = value.length
        let out = '['
        for (let i = 0; i < len; i++) {
          if (i > 0) {
            out += ','
          }
          out += stringifyValidatedPlainKey(value[i])
        }
        return out + ']'
      }
      const record = value as Record<string, unknown>
      const keys = Object.keys(record)
      let out = '{'
      for (let i = 0; i < keys.length; i++) {
        if (i > 0) {
          out += ','
        }
        const key = keys[i]
        out +=
          quoteJsonString(key) + ':' + stringifyValidatedPlainKey(record[key])
      }
      return out + '}'
    }
    case 'bigint':
    case 'function':
    case 'symbol':
    default:
      throw new Error(
        'Unexpected non-plain value in stringifyValidatedPlainKey'
      )
  }
}

/**
 * Fast-path encoder for `"use cache"` cache key parts (`[id, args, implPart]`)
 * that produces the exact byte-for-byte wire format of React Flight's
 * `encodeReply(cacheKeyParts, { temporaryReferences })` when every value in
 * the tree is plain JSON or `undefined`, while also populating the client
 * `temporaryReferences` map with the exact `"$0:..."` paths that `encodeReply`
 * records (so cached entries returning input objects as `$T` references decode
 * identically whether filled by `encodeReply` or this fast path).
 *
 * Returns `null` on any non-plain value (Promises/thenables, React elements,
 * `Date`, `Map`, `Set`, binary data, functions, symbols, bigints, non-finite
 * numbers, `-0`, `Object.create(null)`, class instances, Proxies, custom
 * iterables, `toJSON` hooks, `__proto__` keys, shared object references, or
 * cycles) so the caller falls back to `encodeReply`.
 */
export function tryEncodePlainCacheKeyParts<T extends readonly unknown[]>(
  cacheKeyParts: T,
  temporaryReferences?: unknown
): PlainEncodedCacheKey | null {
  if (isPrototypePolluted()) {
    return null
  }

  let clientTempRefs: Map<string, unknown> | undefined
  if (temporaryReferences !== undefined) {
    if (!(temporaryReferences instanceof Map)) {
      return null
    }
    clientTempRefs = temporaryReferences
  }

  const seen = new Set<object>()
  let needsRevive = false

  function validateValue(
    value: unknown,
    refPath: string | undefined,
    depth: number
  ): boolean {
    if (value === null) {
      return true
    }

    switch (typeof value) {
      case 'string': {
        if (value.length > 0 && value.charCodeAt(0) === 36 /* '$' */) {
          needsRevive = true
        }
        return true
      }
      case 'number': {
        // React's encodeReply encodes NaN, ±Infinity, and -0 as "$NaN", etc.
        return Number.isFinite(value) && (value !== 0 || 1 / value > 0)
      }
      case 'boolean': {
        return true
      }
      case 'undefined': {
        needsRevive = true
        return true
      }
      case 'object': {
        if (depth > MAX_PLAIN_CACHE_KEY_DEPTH || utilTypes.isProxy(value)) {
          return false
        }
        const prevSize = seen.size
        seen.add(value)
        if (seen.size === prevSize) {
          return false
        }
        if (clientTempRefs !== undefined && refPath !== undefined) {
          clientTempRefs.set(refPath, value)
        }

        if (Array.isArray(value)) {
          if (Object.getPrototypeOf(value) !== Array.prototype) {
            return false
          }
          if (
            Object.hasOwn(value, '$$typeof') ||
            Object.hasOwn(value, 'then') ||
            Object.hasOwn(value, 'toJSON')
          ) {
            return false
          }

          const len = value.length
          for (let i = 0; i < len; i++) {
            const descriptor = Object.getOwnPropertyDescriptor(value, i)
            let item: unknown
            if (descriptor === undefined) {
              // Bail out if an inherited index property exists on Array.prototype
              // (which could be an accessor); otherwise it's a sparse hole.
              if (i in value) {
                return false
              }
              needsRevive = true
              continue
            }
            if (descriptor.get !== undefined || descriptor.set !== undefined) {
              return false
            }
            item = descriptor.value
            const childRef =
              refPath !== undefined ? refPath + ':' + i : undefined
            if (!validateValue(item, childRef, depth + 1)) {
              return false
            }
          }
          return true
        }

        // React's encodeReply treats Object.create(null) and class instances as
        // temporary references ("$T"), not plain JSON objects.
        if (Object.getPrototypeOf(value) !== Object.prototype) {
          return false
        }
        if (Symbol.iterator in value || Symbol.asyncIterator in value) {
          return false
        }

        const record = value as Record<string, unknown>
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
            return false
          }
          // Never invoke getters speculatively before knowing the entire tree
          // is plain (a sibling bailout would otherwise re-invoke them in
          // encodeReply).
          const descriptor = Object.getOwnPropertyDescriptor(record, key)
          if (
            descriptor === undefined ||
            descriptor.get !== undefined ||
            descriptor.set !== undefined
          ) {
            return false
          }
          if (!descriptor.enumerable) {
            continue
          }
          // Matches React's processReply: keys containing ':' are not entered
          // into temporaryReferences.
          const childRef =
            refPath !== undefined && key.indexOf(':') === -1
              ? refPath + ':' + key
              : undefined
          if (!validateValue(descriptor.value, childRef, depth + 1)) {
            return false
          }
        }
        return true
      }
      case 'bigint':
      case 'function':
      case 'symbol':
      default:
        return false
    }
  }

  if (
    !validateValue(
      cacheKeyParts,
      clientTempRefs !== undefined ? '$0' : undefined,
      0
    )
  ) {
    clientTempRefs?.clear()
    return null
  }

  const encoded = needsRevive
    ? stringifyValidatedPlainKey(cacheKeyParts)
    : JSON.stringify(cacheKeyParts)
  return { encoded, needsRevive }
}

function finalizeDecodedValue(
  value: unknown,
  revive: boolean,
  serverTempRefs: WeakMap<WeakKey, unknown> | undefined,
  refPath: string | undefined
): unknown {
  if (value === null || typeof value !== 'object') {
    if (revive && typeof value === 'string') {
      if (value === '$undefined') {
        return undefined
      }
      if (value.length > 0 && value.charCodeAt(0) === 36 /* '$' */) {
        return value.slice(1)
      }
    }
    return value
  }

  if (serverTempRefs !== undefined && refPath !== undefined) {
    serverTempRefs.set(value, refPath)
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const item = value[i]
      if (revive && typeof item === 'string') {
        if (item === '$undefined') {
          value[i] = undefined
        } else if (item.length > 0 && item.charCodeAt(0) === 36 /* '$' */) {
          value[i] = item.slice(1)
        }
      } else if (item !== null && typeof item === 'object') {
        finalizeDecodedValue(
          item,
          revive,
          serverTempRefs,
          refPath !== undefined ? refPath + ':' + i : undefined
        )
      }
    }
  } else {
    const record = value as Record<string, unknown>
    for (const key in record) {
      if (!Object.hasOwn(record, key)) {
        continue
      }
      const item = record[key]
      if (revive && typeof item === 'string') {
        if (item === '$undefined') {
          // Matches React's decodeReply (JSON.parse reviver returning undefined
          // deletes the own property on objects while keeping array slots).
          delete record[key]
        } else if (item.length > 0 && item.charCodeAt(0) === 36 /* '$' */) {
          record[key] = item.slice(1)
        }
      } else if (item !== null && typeof item === 'object') {
        finalizeDecodedValue(
          item,
          revive,
          serverTempRefs,
          refPath !== undefined && key.indexOf(':') === -1
            ? refPath + ':' + key
            : undefined
        )
      }
    }
  }

  return value
}

/**
 * Decodes a string produced by `tryEncodePlainCacheKeyParts`, returning a fresh
 * mutation-isolated copy matching React's `decodeReply` (including deleting
 * `undefined`-valued own properties on objects and populating the server
 * `temporaryReferences` WeakMap when provided).
 *
 * Returns `null` if a non-`WeakMap` `temporaryReferences` is passed so the
 * caller can fall back to `decodeReply`.
 */
export function decodePlainCacheKeyParts<T>(
  plainKey: PlainEncodedCacheKey,
  temporaryReferences?: unknown
): T | null {
  let serverTempRefs: WeakMap<WeakKey, unknown> | undefined
  if (temporaryReferences !== undefined) {
    if (!(temporaryReferences instanceof WeakMap)) {
      return null
    }
    serverTempRefs = temporaryReferences
  }

  const parsed: unknown = JSON.parse(plainKey.encoded)
  if (!plainKey.needsRevive && serverTempRefs === undefined) {
    return parsed as T
  }
  return finalizeDecodedValue(
    parsed,
    plainKey.needsRevive,
    serverTempRefs,
    '0'
  ) as T
}

/**
 * Lazily populates a client `temporaryReferences` Map from validated plain
 * cache key parts (`[id, args, implPart]`), matching React's `encodeReply`
 * paths (`"$0:..."`). Used when `tryEncodePlainCacheKeyParts` was called
 * without a `temporaryReferences` map and the call later falls back to
 * `createFromReadableStream`.
 */
export function populateClientTemporaryReferences(
  cacheKeyParts: readonly unknown[],
  temporaryReferences: unknown
): void {
  if (!(temporaryReferences instanceof Map)) {
    return
  }
  const clientTempRefs: Map<string, unknown> = temporaryReferences
  function walk(value: unknown, refPath: string): void {
    if (value === null || typeof value !== 'object') {
      return
    }
    clientTempRefs.set(refPath, value)
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const item = value[i]
        if (item !== null && typeof item === 'object') {
          walk(item, refPath + ':' + i)
        }
      }
    } else {
      const record = value as Record<string, unknown>
      for (const key in record) {
        if (!Object.hasOwn(record, key) || key.indexOf(':') !== -1) {
          continue
        }
        const item = record[key]
        if (item !== null && typeof item === 'object') {
          walk(item, refPath + ':' + key)
        }
      }
    }
  }
  walk(cacheKeyParts, '$0')
}

/**
 * Lazily populates a server `temporaryReferences` WeakMap from decoded plain
 * cache key parts (`[id, args, implPart]`), matching React's `decodeReply`
 * paths (`"0:..."`).
 */
export function populateServerTemporaryReferences(
  decodedCacheKeyParts: unknown,
  temporaryReferences: unknown
): void {
  if (!(temporaryReferences instanceof WeakMap)) {
    return
  }
  finalizeDecodedValue(decodedCacheKeyParts, false, temporaryReferences, '0')
}

/**
 * Clones already-validated plain `args` synchronously (before yielding to any
 * microtask so user code cannot mutate them) and simultaneously records every
 * cloned object/array reference together with its React Flight `"0:1:..."`
 * temporary-reference path. Capturing paths up front ensures that even if the
 * cached function mutates or deletes properties on `args` before returning a
 * removed nested object, the Flight fallback still registers the exact `$T`
 * identity. Matches React's `decodeReply` shape (omits own `undefined`
 * properties on plain objects while preserving `undefined` array slots).
 */
export function cloneValidatedPlainArgsWithRefs(args: unknown[]): {
  readonly args: unknown[]
  readonly objectRefs: Map<object, string> | undefined
} {
  let refs: Map<object, string> | undefined

  function clone(value: unknown, refPath: string | undefined): unknown {
    if (value === null || typeof value !== 'object') {
      return value
    }
    if (refs === undefined) {
      refs = new Map()
    }
    if (Array.isArray(value)) {
      const len = value.length
      const out = new Array(len)
      if (refPath !== undefined) {
        refs.set(out, refPath)
      }
      for (let i = 0; i < len; i++) {
        out[i] = clone(
          value[i],
          refPath !== undefined ? refPath + ':' + i : undefined
        )
      }
      return out
    }
    const record = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    if (refPath !== undefined) {
      refs.set(out, refPath)
    }
    const keys = Object.keys(record)
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]
      const propVal = record[key]
      if (propVal !== undefined) {
        const childPath =
          refPath !== undefined && key.indexOf(':') === -1
            ? refPath + ':' + key
            : undefined
        out[key] = clone(propVal, childPath)
      }
    }
    return out
  }

  return {
    args: clone(args, '0:1') as unknown[],
    objectRefs: refs,
  }
}

/**
 * Collects all object/array references inside decoded `args` into a `Set` so
 * `tryClonePlainCacheValue` can detect when a cached function returns one of
 * its argument objects by reference (requiring `$T` Flight encoding).
 */
export function collectPlainObjectReferences(
  root: unknown
): Set<object> | undefined {
  let refs: Set<object> | undefined
  function walk(value: unknown): void {
    if (value === null || typeof value !== 'object') {
      return
    }
    if (refs === undefined) {
      refs = new Set()
    }
    refs.add(value)
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const item = value[i]
        if (item !== null && typeof item === 'object') {
          walk(item)
        }
      }
    } else {
      const record = value as Record<string, unknown>
      const keys = Object.keys(record)
      for (let i = 0; i < keys.length; i++) {
        const item = record[keys[i]]
        if (item !== null && typeof item === 'object') {
          walk(item)
        }
      }
    }
  }
  walk(root)
  return refs
}
