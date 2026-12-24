import { stringifyCookie } from '../../web/spec-extension/cookies'
import type { I18NConfig } from '../../config-shared'
import { NextURL } from '../next-url'
import {
  NEXT_RESPONSE_BUFFERED_BODY,
  NEXT_RESPONSE_FAST_SEND,
  NEXT_RESPONSE_NO_MIDDLEWARE_HEADERS,
  validateURL,
} from '../utils'
import { ReflectAdapter } from './adapters/reflect'

import { ResponseCookies } from './cookies'

const INTERNALS = Symbol('internal response')
const REDIRECTS = new Set([301, 302, 303, 307, 308])
const FAST_RESPONSE_INTEROP_KEY = Symbol.for('next.response.fastInterop')
const NATIVE_RESPONSE_PROTO_PATCHED_KEY = Symbol.for(
  'next.response.nativeProtoPatched'
)
const LINKED_HEADERS_MAP_KEY = Symbol.for('next.headers.linkedTargets')
const HEADERS_MATERIALIZE_KEY = Symbol.for('next.headers.materialize')

type FastResponseInterop = {
  proto: Record<string | symbol, unknown>
  materialize: (self: unknown) => Response
}

type FastResponseState = {
  rawBody: string | undefined
  status: number
  statusText: string
  defaultContentType: string | undefined
  headersInit: Record<string, string> | undefined
  headers: Headers | undefined
  native: Response | undefined
  bodyUsed: boolean
}

export type FastSendPayload = {
  status: number
  statusText: string
  rawBody?: string | Uint8Array | null
  rawStream?: ReadableStream<Uint8Array>
  defaultContentType: string | undefined
  headers: Headers | undefined
  headersInit: Record<string, string> | undefined
  markUsed: () => void
}

const NativeResponseCtor: typeof Response =
  (globalThis as Record<symbol, typeof Response>)[
    Symbol.for('next.nativeResponse')
  ] || Response

function isFastNullBodyStatus(status: number): boolean {
  return status === 101 || status === 204 || status === 205 || status === 304
}

const VALID_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

function isValidFastStatusText(statusText: string): boolean {
  for (let i = 0; i < statusText.length; i++) {
    const c = statusText.charCodeAt(i)
    if (c > 255 || c === 127 || (c < 32 && c !== 9)) return false
  }
  return true
}

function isValidFastHeaderValue(value: string): boolean {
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

function isPlainFastHeadersRecord(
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
    if (
      lower === 'set-cookie' ||
      lower === 'content-encoding' ||
      lower === 'content-length' ||
      lower === 'transfer-encoding' ||
      lower === 'x-middleware-set-cookie' ||
      lower === 'trailer'
    ) {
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

function canUseFastInit(init: ResponseInit | undefined): boolean {
  if (init === undefined) return true
  if (
    typeof init !== 'object' ||
    init === null ||
    init instanceof Response ||
    Object.getPrototypeOf(init) !== Object.prototype
  ) {
    return false
  }
  // Check Fetch & NextResponse init descriptors directly before any property
  // read so non-enumerable getters are never evaluated twice.
  const statusDesc = Object.getOwnPropertyDescriptor(init, 'status')
  if (statusDesc && !('value' in statusDesc)) return false
  const statusTextDesc = Object.getOwnPropertyDescriptor(init, 'statusText')
  if (statusTextDesc && !('value' in statusTextDesc)) return false
  const headersDesc = Object.getOwnPropertyDescriptor(init, 'headers')
  if (headersDesc && !('value' in headersDesc)) return false
  if (
    Object.getOwnPropertyDescriptor(init, 'url') ||
    Object.getOwnPropertyDescriptor(init, 'nextConfig')
  ) {
    return false
  }
  for (const key in init) {
    if (key !== 'status' && key !== 'statusText' && key !== 'headers') {
      return false
    }
  }
  const status = statusDesc ? statusDesc.value : 200
  if (
    typeof status !== 'number' ||
    !Number.isInteger(status) ||
    status < 200 ||
    status > 599 ||
    isFastNullBodyStatus(status)
  ) {
    return false
  }
  const statusText = statusTextDesc ? statusTextDesc.value : undefined
  if (
    statusText !== undefined &&
    (typeof statusText !== 'string' || !isValidFastStatusText(statusText))
  ) {
    return false
  }
  const headers = headersDesc ? headersDesc.value : undefined
  if (!isPlainFastHeadersRecord(headers)) {
    return false
  }
  return true
}

function buildFastHeaders(fast: FastResponseState): Headers {
  const headers = fast.headersInit
    ? new Headers(fast.headersInit)
    : new Headers()
  if (fast.defaultContentType && !headers.has('content-type')) {
    headers.set('content-type', fast.defaultContentType)
  }
  fast.headers = headers
  return headers
}

function syncHeadersTo(source: Headers, target: Headers): void {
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

function ensureLinkedHeadersMap(): WeakMap<Headers, Headers> | undefined {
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

function linkHeaders(source: Headers, target: Headers): void {
  if (source === target) return
  ensureLinkedHeadersMap()?.set(source, target)
}

function materializeFastNative(fast: FastResponseState): Response {
  if (!fast.native) {
    const hadExistingHeaders = fast.headers !== undefined
    const headers = fast.headers ?? buildFastHeaders(fast)
    const body = fast.bodyUsed ? '' : (fast.rawBody ?? null)
    const native = new NativeResponseCtor(body, {
      status: fast.status,
      statusText: fast.statusText,
      headers,
    })
    if (fast.bodyUsed) {
      // Drain the placeholder stream synchronously so native.bodyUsed stays
      // true and post-delivery inspection matches a consumed native Response.
      void native.arrayBuffer().catch(() => {})
    }
    // Preserve header identity if a caller (or cookies proxy) already obtained
    // `fast.headers` before materialization; otherwise adopt `native.headers`.
    if (!hadExistingHeaders) {
      fast.headers = native.headers
    } else {
      linkHeaders(headers, native.headers)
    }
    fast.native = native
    fast.rawBody = undefined
  }
  return fast.native
}

function createFastNextResponse<Body>(
  proto: object,
  rawBody: string,
  status: number,
  statusText: string,
  defaultContentType: string | undefined,
  headersInit: Record<string, string> | undefined,
  init: ResponseInit
): NextResponse<Body> {
  const res = Object.create(proto) as NextResponse<Body>
  res[INTERNALS] = {
    cookies: undefined,
    initialCookies: undefined,
    init,
    url: undefined,
    fast: {
      rawBody,
      status,
      statusText,
      defaultContentType,
      headersInit,
      headers: undefined,
      native: undefined,
      bodyUsed: false,
    },
  }
  return res
}

function handleMiddlewareField(
  init: MiddlewareResponseInit | undefined,
  headers: Headers
) {
  if (init?.request?.headers) {
    if (!(init.request.headers instanceof Headers)) {
      throw new Error('request.headers must be an instance of Headers')
    }

    const keys = []
    for (const [key, value] of init.request.headers) {
      headers.set('x-middleware-request-' + key, value)
      keys.push(key)
    }

    headers.set('x-middleware-override-headers', keys.join(','))
  }
}

// If Set-Cookie was added directly after construction, it wasn't part of the
// original cookie jar. Start empty but still write mutations to the live headers.
function emptyResponseCookies(headers: Headers): ResponseCookies {
  if (!headers.has('set-cookie')) return new ResponseCookies(headers)

  const view: Pick<Headers, 'getSetCookie' | 'append' | 'delete'> = {
    getSetCookie: () => [],
    append: (name, value) => headers.append(name, value),
    delete: (name) => headers.delete(name),
  }
  return new ResponseCookies(view as Headers)
}

/**
 * This class extends the [Web `Response` API](https://developer.mozilla.org/docs/Web/API/Response) with additional convenience methods.
 *
 * Read more: [Next.js Docs: `NextResponse`](https://nextjs.org/docs/app/api-reference/functions/next-response)
 */
export class NextResponse<Body = unknown> extends Response {
  [INTERNALS]!: {
    cookies: ResponseCookies | undefined
    initialCookies: ResponseCookies | undefined
    init: ResponseInit
    url?: NextURL
    body?: Body
    fast?: FastResponseState
  };
  /** @internal */
  [NEXT_RESPONSE_BUFFERED_BODY]?: Response['body']

  constructor(body?: BodyInit | null, init: ResponseInit = {}) {
    if (
      process.env.NEXT_RUNTIME !== 'edge' &&
      new.target === NextResponse &&
      typeof body === 'string' &&
      canUseFastInit(init)
    ) {
      const headersInit = init.headers as Record<string, string> | undefined
      return createFastNextResponse<Body>(
        FastNextResponseProto,
        body,
        init.status ?? 200,
        init.statusText ?? '',
        'text/plain;charset=UTF-8',
        headersInit ? { ...headersInit } : undefined,
        init
      )
    }

    super(body, init)

    if (typeof body === 'string') {
      // Remember the stream, not a second copy of its contents. A clone or
      // an overridden body getter can expose a different stream at send time.
      this[NEXT_RESPONSE_BUFFERED_BODY] = super.body
    }

    const headers = this.headers
    const host = init.url ? headers.get('host') : null
    this[INTERNALS] = {
      cookies: undefined,
      // Preserve construction-time parsing (including validation) when present.
      initialCookies: headers.has('set-cookie')
        ? new ResponseCookies(headers)
        : undefined,
      init,
      url: init.url
        ? new NextURL(init.url, {
            headers: host ? { host } : undefined,
            nextConfig: init.nextConfig,
          })
        : undefined,
    }
  }

  /** @internal */
  [NEXT_RESPONSE_FAST_SEND](): FastSendPayload | undefined {
    if (!Object.prototype.hasOwnProperty.call(this, INTERNALS)) {
      return undefined
    }
    const fast = this[INTERNALS]?.fast
    if (
      !fast ||
      fast.native !== undefined ||
      fast.bodyUsed ||
      fast.rawBody === undefined ||
      Object.prototype.hasOwnProperty.call(this, 'body') ||
      Object.prototype.hasOwnProperty.call(this, 'status') ||
      Object.prototype.hasOwnProperty.call(this, 'statusText') ||
      Object.prototype.hasOwnProperty.call(this, 'headers')
    ) {
      return undefined
    }
    return {
      status: fast.status,
      statusText: fast.statusText,
      rawBody: fast.rawBody,
      defaultContentType: fast.defaultContentType,
      headers: fast.headers,
      headersInit: fast.headersInit,
      markUsed: () => {
        fast.bodyUsed = true
        fast.rawBody = undefined
      },
    }
  }

  /** @internal */
  [NEXT_RESPONSE_NO_MIDDLEWARE_HEADERS](): boolean {
    if (!Object.prototype.hasOwnProperty.call(this, INTERNALS)) {
      return false
    }
    if (Object.prototype.hasOwnProperty.call(this, 'headers')) {
      return false
    }
    const fast = this[INTERNALS]?.fast
    return Boolean(fast && !fast.native && !fast.headers && !fast.headersInit)
  }

  [Symbol.for('edge-runtime.inspect.custom')]() {
    return {
      cookies: this.cookies,
      url: this.url,
      // rest of props come from Response
      body: this.body,
      bodyUsed: this.bodyUsed,
      headers: Object.fromEntries(this.headers),
      ok: this.ok,
      redirected: this.redirected,
      status: this.status,
      statusText: this.statusText,
      type: this.type,
    }
  }

  public get cookies() {
    const internals = this[INTERNALS]
    let cookiesProxy = internals.cookies
    if (cookiesProxy === undefined) {
      const headers = this.headers
      const init = internals.init
      const cookies = internals.initialCookies ?? emptyResponseCookies(headers)

      cookiesProxy = internals.cookies = new Proxy(cookies, {
        get(target, prop, receiver) {
          switch (prop) {
            case 'delete':
            case 'set': {
              return (...args: [string, string]) => {
                const result = Reflect.apply(target[prop], target, args)
                const newHeaders = new Headers(headers)

                if (result instanceof ResponseCookies) {
                  headers.set(
                    'x-middleware-set-cookie',
                    result
                      .getAll()
                      .map((cookie) => stringifyCookie(cookie))
                      .join(',')
                  )
                }

                handleMiddlewareField(init, newHeaders)
                return result
              }
            }
            default:
              return ReflectAdapter.get(target, prop, receiver)
          }
        },
      })
    }
    return cookiesProxy
  }

  static json<JsonBody>(
    body: JsonBody,
    init?: ResponseInit
  ): NextResponse<JsonBody> {
    if (process.env.NEXT_RUNTIME !== 'edge' && canUseFastInit(init)) {
      const status = init?.status ?? 200
      const statusText = init?.statusText ?? ''
      const headersInit = init?.headers as Record<string, string> | undefined
      const copiedHeaders = headersInit ? { ...headersInit } : undefined
      const serialized = JSON.stringify(body)
      if (serialized === undefined) {
        throw new TypeError('Value is not JSON serializable')
      }
      return createFastNextResponse<JsonBody>(
        FastNextResponseProto,
        serialized,
        status,
        statusText,
        'application/json',
        copiedHeaders,
        init ?? {}
      )
    }

    if (init !== undefined) {
      // Fetch converts the dictionary exactly once, before calling toJSON.
      // Spreading init would also evaluate unrelated getters.
      const response = Response.json(body, init)
      const stream = response.body
      const result = new NextResponse<JsonBody>(stream, response)
      result[NEXT_RESPONSE_BUFFERED_BODY] = stream
      return result
    }

    const serialized = JSON.stringify(body)
    if (serialized === undefined) {
      throw new TypeError('Value is not JSON serializable')
    }
    return new NextResponse<JsonBody>(serialized, {
      headers: { 'content-type': 'application/json' },
    })
  }

  static redirect(url: string | NextURL | URL, init?: number | ResponseInit) {
    const status = typeof init === 'number' ? init : (init?.status ?? 307)
    if (!REDIRECTS.has(status)) {
      throw new RangeError(
        'Failed to execute "redirect" on "response": Invalid status code'
      )
    }
    const initObj = typeof init === 'object' ? init : {}
    const headers = new Headers(initObj?.headers)
    headers.set('Location', validateURL(url))

    return new NextResponse(null, {
      ...initObj,
      headers,
      status,
    })
  }

  static rewrite(
    destination: string | NextURL | URL,
    init?: MiddlewareResponseInit
  ) {
    const headers = new Headers(init?.headers)
    headers.set('x-middleware-rewrite', validateURL(destination))

    handleMiddlewareField(init, headers)
    return new NextResponse(null, { ...init, headers })
  }

  static next(init?: MiddlewareResponseInit) {
    const headers = new Headers(init?.headers)
    headers.set('x-middleware-next', '1')

    handleMiddlewareField(init, headers)
    return new NextResponse(null, { ...init, headers })
  }
}

// Dedicated prototype inheriting from NextResponse.prototype so regular
// `new NextResponse(...)` instances keep untouched native Response getters
// (both Node and Edge Runtime) while fast string/JSON responses skip undici
// Response/ReadableStream allocation and still pass `instanceof NextResponse &&
// instanceof Response`.
const FastNextResponseProto: Record<string | symbol, any> = Object.create(
  NextResponse.prototype
)

Object.defineProperties(FastNextResponseProto, {
  status: {
    configurable: true,
    enumerable: true,
    get(this: NextResponse) {
      const fast = this[INTERNALS].fast!
      return fast.native ? fast.native.status : fast.status
    },
  },
  statusText: {
    configurable: true,
    enumerable: true,
    get(this: NextResponse) {
      const fast = this[INTERNALS].fast!
      return fast.native ? fast.native.statusText : fast.statusText
    },
  },
  ok: {
    configurable: true,
    enumerable: true,
    get(this: NextResponse) {
      const fast = this[INTERNALS].fast!
      if (fast.native) return fast.native.ok
      return fast.status >= 200 && fast.status < 300
    },
  },
  redirected: {
    configurable: true,
    enumerable: true,
    get(this: NextResponse) {
      const fast = this[INTERNALS].fast!
      return fast.native ? fast.native.redirected : false
    },
  },
  type: {
    configurable: true,
    enumerable: true,
    get(this: NextResponse) {
      const fast = this[INTERNALS].fast!
      return fast.native ? fast.native.type : 'default'
    },
  },
  url: {
    configurable: true,
    enumerable: true,
    get(this: NextResponse) {
      const fast = this[INTERNALS].fast!
      return fast.native ? fast.native.url : ''
    },
  },
  headers: {
    configurable: true,
    enumerable: true,
    get(this: NextResponse) {
      const fast = this[INTERNALS].fast!
      if (fast.headers) return fast.headers
      if (fast.native) return fast.native.headers
      return buildFastHeaders(fast)
    },
  },
  body: {
    configurable: true,
    enumerable: true,
    get(this: NextResponse) {
      const fast = this[INTERNALS].fast!
      return materializeFastNative(fast).body
    },
  },
  bodyUsed: {
    configurable: true,
    enumerable: true,
    get(this: NextResponse) {
      const fast = this[INTERNALS].fast!
      if (fast.bodyUsed) return true
      return fast.native ? fast.native.bodyUsed : false
    },
  },
})

for (const method of [
  'text',
  'json',
  'arrayBuffer',
  'blob',
  'formData',
  'bytes',
] as const) {
  if (
    typeof (NativeResponseCtor.prototype as unknown as Record<string, unknown>)[
      method
    ] !== 'function'
  ) {
    continue
  }
  Object.defineProperty(FastNextResponseProto, method, {
    configurable: true,
    writable: true,
    enumerable: false,
    value(this: NextResponse, ...args: unknown[]) {
      const fast = this[INTERNALS].fast!
      if (fast.bodyUsed) {
        return Promise.reject(
          new TypeError('Body is unusable: Body has already been read')
        )
      }
      const native = materializeFastNative(fast)
      if (fast.headers && fast.headers !== native.headers) {
        syncHeadersTo(fast.headers, native.headers)
      }
      const fn = native[method] as (...fnArgs: unknown[]) => unknown
      return fn.apply(native, args)
    },
  })
}

Object.defineProperty(FastNextResponseProto, 'clone', {
  configurable: true,
  writable: true,
  enumerable: false,
  value(this: NextResponse) {
    const fast = this[INTERNALS].fast!
    if (fast.bodyUsed) {
      throw new TypeError('Response.clone: Body has already been consumed.')
    }
    const native = materializeFastNative(fast)
    if (fast.headers && fast.headers !== native.headers) {
      syncHeadersTo(fast.headers, native.headers)
    }
    return native.clone()
  },
})

const fastNextResponseInterop: FastResponseInterop = {
  proto: FastNextResponseProto,
  materialize(self: unknown): Response {
    const fast = (self as NextResponse)[INTERNALS].fast!
    const native = materializeFastNative(fast)
    if (fast.headers && fast.headers !== native.headers) {
      syncHeadersTo(fast.headers, native.headers)
    }
    return native
  },
}

Object.defineProperty(FastNextResponseProto, FAST_RESPONSE_INTEROP_KEY, {
  configurable: true,
  writable: true,
  enumerable: false,
  value(this: NextResponse) {
    return this[INTERNALS]?.fast ? fastNextResponseInterop : undefined
  },
})

// Ensure direct `Response.prototype.<method|getter>.call(fastNextResponse)`
// calls work even when `fast-response.external` has not been loaded (or when
// consumers hold a reference to the underlying native `Response.prototype`).
if (
  process.env.NEXT_RUNTIME !== 'edge' &&
  typeof NativeResponseCtor === 'function' &&
  NativeResponseCtor.prototype
) {
  ensureLinkedHeadersMap()
  const nativeProto = NativeResponseCtor.prototype as unknown as Record<
    string | symbol,
    unknown
  >
  if (!nativeProto[NATIVE_RESPONSE_PROTO_PATCHED_KEY]) {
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
}

interface ResponseInit extends globalThis.ResponseInit {
  nextConfig?: {
    basePath?: string
    i18n?: I18NConfig
    trailingSlash?: boolean
  }
  url?: string
}

interface ModifiedRequest {
  /**
   * If this is set, the request headers will be overridden with this value.
   */
  headers?: Headers
}

interface MiddlewareResponseInit extends globalThis.ResponseInit {
  /**
   * These fields will override the request from clients.
   */
  request?: ModifiedRequest
}
