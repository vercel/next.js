// Shared pure helpers for lazy Web Response (`fast-response.external.ts`) and
// `NextResponse` (`web/spec-extension/response.ts`). Kept free of Node built-in
// imports so it also loads cleanly under edge-runtime test environments.

export const NATIVE_RESPONSE_KEY = Symbol.for('next.nativeResponse')
export const FAST_SEND_KEY = Symbol.for('next.response.fastSend')
export const NO_MIDDLEWARE_HEADERS_KEY = Symbol.for(
  'next.response.noMiddlewareHeaders'
)
export const FAST_RESPONSE_INTEROP_KEY = Symbol.for('next.response.fastInterop')
export const NATIVE_RESPONSE_PROTO_PATCHED_KEY = Symbol.for(
  'next.response.nativeProtoPatched'
)
export const LINKED_HEADERS_MAP_KEY = Symbol.for('next.headers.linkedTargets')
export const HEADERS_MATERIALIZE_KEY = Symbol.for('next.headers.materialize')
export const LAZY_REQUEST_MATERIALIZE_KEY = Symbol.for(
  'next.request.materialize'
)
export const LAZY_REQUEST_FAST_PROTO_KEY = Symbol.for('next.request.fastProto')

export type FastResponseInterop = {
  proto: Record<string | symbol, unknown>
  materialize: (self: unknown) => Response
}

const VALID_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

export function isFastNullBodyStatus(status: number): boolean {
  return status === 101 || status === 204 || status === 205 || status === 304
}

export function isValidFastStatusText(statusText: string): boolean {
  for (let i = 0; i < statusText.length; i++) {
    const c = statusText.charCodeAt(i)
    if (c > 255 || c === 127 || (c < 32 && c !== 9)) return false
  }
  return true
}

export function isValidFastHeaderValue(value: string): boolean {
  const len = value.length
  if (len > 0) {
    const first = value.charCodeAt(0)
    const last = value.charCodeAt(len - 1)
    if (
      first === 32 ||
      first === 9 ||
      first === 10 ||
      first === 13 ||
      last === 32 ||
      last === 9 ||
      last === 10 ||
      last === 13
    ) {
      return false
    }
  }
  for (let i = 0; i < len; i++) {
    const c = value.charCodeAt(i)
    if (c === 0 || c === 10 || c === 13 || c > 255) return false
  }
  return true
}

function isExcludedFastHeaderName(lower: string): boolean {
  return (
    lower === '__proto__' ||
    lower === 'set-cookie' ||
    lower === 'content-encoding' ||
    lower === 'content-length' ||
    lower === 'transfer-encoding' ||
    lower === 'x-middleware-set-cookie' ||
    lower === 'x-middleware-rewrite' ||
    lower === 'x-middleware-next' ||
    lower === 'trailer'
  )
}

export function isPlainFastHeadersRecord(
  headers: HeadersInit | undefined
): headers is Record<string, string> | undefined {
  if (headers === undefined) return true
  if (
    typeof headers !== 'object' ||
    headers === null ||
    Array.isArray(headers) ||
    headers instanceof Headers ||
    Object.getPrototypeOf(headers) !== Object.prototype ||
    Symbol.iterator in headers ||
    Object.getOwnPropertySymbols(headers).length > 0
  ) {
    return false
  }
  let seen: Set<string> | undefined
  let firstLower: string | undefined
  for (const key in headers) {
    const desc = Object.getOwnPropertyDescriptor(headers, key)
    if (!desc || !('value' in desc) || typeof desc.value !== 'string') {
      return false
    }
    if (!VALID_HEADER_NAME.test(key) || !isValidFastHeaderValue(desc.value)) {
      return false
    }
    const lower = key.toLowerCase()
    if (isExcludedFastHeaderName(lower)) {
      return false
    }
    if (firstLower === undefined) {
      firstLower = lower
    } else if (seen === undefined) {
      if (lower === firstLower) return false
      seen = new Set([firstLower, lower])
    } else if (seen.has(lower)) {
      return false
    } else {
      seen.add(lower)
    }
  }
  return true
}

/**
 * Validates and snapshots a plain-object `HeadersInit` or built-in `Headers`
 * instance into an owned `Record<string, string>` in a single pass.
 *
 * Returns:
 * - `undefined` when no headers were supplied (or a `Headers` instance is empty)
 * - a copied `Record<string, string>` when all headers are safe for the lazy
 *   fast response path (no `set-cookie`, framing, or `x-middleware-*` headers)
 * - `null` when the caller should fall back to native `Response`
 */
export function extractFastHeadersRecord(
  headers: HeadersInit | undefined
): Record<string, string> | undefined | null {
  if (headers === undefined) return undefined
  if (typeof headers !== 'object' || headers === null) {
    return null
  }
  const proto = Object.getPrototypeOf(headers)
  if (proto === Object.prototype) {
    if (
      Symbol.iterator in headers ||
      Object.getOwnPropertySymbols(headers).length > 0
    ) {
      return null
    }
    let copied: Record<string, string> | undefined
    const record = headers as Record<string, unknown>
    for (const key in record) {
      const desc = Object.getOwnPropertyDescriptor(record, key)
      if (!desc || !('value' in desc) || typeof desc.value !== 'string') {
        return null
      }
      if (!VALID_HEADER_NAME.test(key) || !isValidFastHeaderValue(desc.value)) {
        return null
      }
      const lower = key.toLowerCase()
      if (isExcludedFastHeaderName(lower)) {
        return null
      }
      if (copied === undefined) {
        copied = { [lower]: desc.value }
      } else if (Object.prototype.hasOwnProperty.call(copied, lower)) {
        return null
      } else {
        copied[lower] = desc.value
      }
    }
    return copied
  }
  if (
    typeof Headers === 'function' &&
    proto === Headers.prototype &&
    Object.getOwnPropertySymbols(headers).length === 0
  ) {
    let copied: Record<string, string> | undefined
    try {
      for (const [key, value] of headers as Headers) {
        if (isExcludedFastHeaderName(key)) {
          return null
        }
        ;(copied ??= {})[key] = value
      }
    } catch {
      return null
    }
    return copied
  }
  return null
}

export function syncHeadersTo(source: Headers, target: Headers): void {
  for (const key of Array.from(target.keys())) {
    target.delete(key)
  }
  for (const [key, value] of source.entries()) {
    if (key !== 'set-cookie') {
      target.append(key, value)
    }
  }
  for (const cookie of source.getSetCookie()) {
    target.append('set-cookie', cookie)
  }
}

export function ensureLinkedHeadersMap():
  | WeakMap<Headers, Headers>
  | undefined {
  if (
    process.env.NEXT_RUNTIME === 'edge' ||
    typeof Headers !== 'function' ||
    !Headers.prototype
  ) {
    return undefined
  }
  const proto = Headers.prototype as unknown as Record<string | symbol, unknown>
  const existing = proto[LINKED_HEADERS_MAP_KEY] as
    | WeakMap<Headers, Headers>
    | undefined
  if (existing) return existing

  const linkedTargets = new WeakMap<Headers, Headers>()
  Object.defineProperty(proto, LINKED_HEADERS_MAP_KEY, {
    value: linkedTargets,
  })

  for (const method of ['set', 'append'] as const) {
    const desc = Object.getOwnPropertyDescriptor(proto, method)
    if (!desc || !desc.configurable || typeof desc.value !== 'function') {
      continue
    }
    const orig = desc.value as (
      this: Headers,
      name: string,
      value: string
    ) => void
    const wrapper = function (this: Headers, name: string, value: string) {
      if (typeof this === 'object' && this !== null) {
        const materializeHeaders = (this as unknown as Record<symbol, unknown>)[
          HEADERS_MATERIALIZE_KEY
        ]
        if (typeof materializeHeaders === 'function') {
          const targetHeaders = (materializeHeaders as () => Headers).call(this)
          return orig.apply(
            targetHeaders,
            arguments as unknown as [string, string]
          )
        }
      }
      if (arguments.length < 2 || typeof this !== 'object' || this === null) {
        return orig.apply(this, arguments as unknown as [string, string])
      }
      const target = linkedTargets.get(this)
      if (!target) {
        return orig.call(this, name, value)
      }
      const key = `${name}`
      const val = `${value}`
      const result = orig.call(this, key, val)
      orig.call(target, key, val)
      return result
    }
    Object.defineProperty(wrapper, 'name', {
      value: method,
      configurable: true,
    })
    Object.defineProperty(proto, method, {
      configurable: true,
      writable: true,
      enumerable: desc.enumerable,
      value: wrapper,
    })
  }

  const deleteDesc = Object.getOwnPropertyDescriptor(proto, 'delete')
  if (
    deleteDesc &&
    deleteDesc.configurable &&
    typeof deleteDesc.value === 'function'
  ) {
    const origDelete = deleteDesc.value as (this: Headers, name: string) => void
    const deleteWrapper = function (this: Headers, name: string) {
      if (typeof this === 'object' && this !== null) {
        const materializeHeaders = (this as unknown as Record<symbol, unknown>)[
          HEADERS_MATERIALIZE_KEY
        ]
        if (typeof materializeHeaders === 'function') {
          const targetHeaders = (materializeHeaders as () => Headers).call(this)
          return origDelete.apply(
            targetHeaders,
            arguments as unknown as [string]
          )
        }
      }
      if (arguments.length < 1 || typeof this !== 'object' || this === null) {
        return origDelete.apply(this, arguments as unknown as [string])
      }
      const target = linkedTargets.get(this)
      if (!target) {
        return origDelete.call(this, name)
      }
      const key = `${name}`
      const result = origDelete.call(this, key)
      origDelete.call(target, key)
      return result
    }
    Object.defineProperty(deleteWrapper, 'name', {
      value: 'delete',
      configurable: true,
    })
    Object.defineProperty(proto, 'delete', {
      configurable: true,
      writable: true,
      enumerable: deleteDesc.enumerable,
      value: deleteWrapper,
    })
  }

  for (const readMethod of [
    'get',
    'has',
    'getSetCookie',
    'entries',
    'keys',
    'values',
    'forEach',
  ] as const) {
    const desc = Object.getOwnPropertyDescriptor(proto, readMethod)
    if (!desc || !desc.configurable || typeof desc.value !== 'function') {
      continue
    }
    const origRead = desc.value as (...args: unknown[]) => unknown
    const readWrapper = function (this: Headers, ...args: unknown[]) {
      if (typeof this === 'object' && this !== null) {
        const materializeHeaders = (this as unknown as Record<symbol, unknown>)[
          HEADERS_MATERIALIZE_KEY
        ]
        if (typeof materializeHeaders === 'function') {
          const targetHeaders = (materializeHeaders as () => Headers).call(this)
          if (readMethod === 'forEach' && typeof args[0] === 'function') {
            const cb = args[0] as (
              value: string,
              key: string,
              parent: Headers
            ) => void
            const thisArg = args[1]
            return origRead.call(
              targetHeaders,
              (value: string, key: string) => {
                cb.call(thisArg, value, key, this)
              }
            )
          }
          return origRead.apply(targetHeaders, args)
        }
      }
      return origRead.apply(this, args)
    }
    Object.defineProperty(readWrapper, 'name', {
      value: readMethod,
      configurable: true,
    })
    Object.defineProperty(proto, readMethod, {
      configurable: true,
      writable: true,
      enumerable: desc.enumerable,
      value: readWrapper,
    })
    if (readMethod === 'entries' && proto[Symbol.iterator] === origRead) {
      const iterDesc = Object.getOwnPropertyDescriptor(proto, Symbol.iterator)
      if (iterDesc && iterDesc.configurable) {
        Object.defineProperty(proto, Symbol.iterator, {
          configurable: true,
          writable: true,
          enumerable: iterDesc.enumerable,
          value: readWrapper,
        })
      }
    }
  }

  return linkedTargets
}

export function linkHeaders(source: Headers, target: Headers): void {
  if (source === target) return
  ensureLinkedHeadersMap()?.set(source, target)
}

export function patchNativeResponsePrototype(
  nativeProto: Record<string | symbol, unknown>
): void {
  if (nativeProto[NATIVE_RESPONSE_PROTO_PATCHED_KEY]) return
  Object.defineProperty(nativeProto, NATIVE_RESPONSE_PROTO_PATCHED_KEY, {
    value: true,
  })

  const keys: (string | symbol)[] = Object.getOwnPropertyNames(nativeProto)
  const inspectSym = Symbol.for('nodejs.util.inspect.custom')
  if (Object.prototype.hasOwnProperty.call(nativeProto, inspectSym)) {
    keys.push(inspectSym)
  }

  for (const key of keys) {
    if (key === 'constructor') continue
    const desc = Object.getOwnPropertyDescriptor(nativeProto, key)
    if (!desc || !desc.configurable) continue
    if (typeof desc.get === 'function') {
      const origGet = desc.get
      Object.defineProperty(nativeProto, key, {
        configurable: true,
        enumerable: desc.enumerable,
        get(this: unknown) {
          const getInterop =
            typeof this === 'object' && this !== null
              ? (this as Record<symbol, unknown>)[FAST_RESPONSE_INTEROP_KEY]
              : undefined
          if (typeof getInterop === 'function') {
            const interop = (
              getInterop as () => FastResponseInterop | undefined
            ).call(this)
            if (interop) {
              const fastDesc = Object.getOwnPropertyDescriptor(
                interop.proto,
                key
              )
              if (typeof fastDesc?.get === 'function') {
                return fastDesc.get.call(this)
              }
              return origGet.call(interop.materialize(this))
            }
          }
          return origGet.call(this)
        },
      })
    } else if (typeof desc.value === 'function') {
      const origMethod = desc.value as (...args: unknown[]) => unknown
      Object.defineProperty(nativeProto, key, {
        configurable: true,
        writable: true,
        enumerable: desc.enumerable,
        value(this: unknown, ...args: unknown[]) {
          const getInterop =
            typeof this === 'object' && this !== null
              ? (this as Record<symbol, unknown>)[FAST_RESPONSE_INTEROP_KEY]
              : undefined
          if (typeof getInterop === 'function') {
            const interop = (
              getInterop as () => FastResponseInterop | undefined
            ).call(this)
            if (interop) {
              const fastDesc = Object.getOwnPropertyDescriptor(
                interop.proto,
                key
              )
              if (typeof fastDesc?.value === 'function') {
                return (
                  fastDesc.value as (...fnArgs: unknown[]) => unknown
                ).apply(this, args)
              }
              return origMethod.apply(interop.materialize(this), args)
            }
          }
          return origMethod.apply(this, args)
        },
      })
    }
  }
}
