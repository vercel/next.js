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
import {
  FAST_RESPONSE_INTEROP_KEY,
  NATIVE_RESPONSE_KEY,
  ensureLinkedHeadersMap,
  extractFastHeadersRecord,
  isFastNullBodyStatus,
  isValidFastStatusText,
  linkHeaders,
  patchNativeResponsePrototype,
  syncHeadersTo,
  type FastResponseInterop,
} from '../../node-environment-extensions/fast-response-helpers.external'

const INTERNALS = Symbol('internal response')
const REDIRECTS = new Set([301, 302, 303, 307, 308])
const EMPTY_RESPONSE_INIT: ResponseInit = Object.freeze({})

class FastNextResponseState {
  public rawBody: string | undefined
  public readonly rawStream = undefined
  public status: number
  public statusText: string
  public defaultContentType: string | undefined
  public headersInit: Record<string, string> | undefined
  public headers: Headers | undefined = undefined
  public native: Response | undefined = undefined
  public bodyUsed = false

  constructor(
    rawBody: string,
    status: number,
    statusText: string,
    defaultContentType: string | undefined,
    headersInit: Record<string, string> | undefined
  ) {
    this.rawBody = rawBody
    this.status = status
    this.statusText = statusText
    this.defaultContentType = defaultContentType
    this.headersInit = headersInit
  }

  public markUsed(): void {
    this.bodyUsed = true
    this.rawBody = undefined
  }
}

type FastResponseState = FastNextResponseState

class FastNextResponseInternals {
  public cookies: ResponseCookies | undefined = undefined
  public initialCookies: ResponseCookies | undefined = undefined
  public init: ResponseInit
  public url: NextURL | undefined = undefined
  public fast: FastResponseState

  constructor(init: ResponseInit, fast: FastResponseState) {
    this.init = init
    this.fast = fast
  }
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
  (globalThis as Record<symbol, typeof Response>)[NATIVE_RESPONSE_KEY] ||
  Response

type ExtractedFastNextInit = {
  status: number
  statusText: string
  headersInit: Record<string, string> | undefined
}

const DEFAULT_FAST_NEXT_INIT: ExtractedFastNextInit = {
  status: 200,
  statusText: '',
  headersInit: undefined,
}

function tryExtractFastNextInit(
  init: ResponseInit | undefined
): ExtractedFastNextInit | null {
  if (init === undefined) return DEFAULT_FAST_NEXT_INIT
  if (
    typeof init !== 'object' ||
    init === null ||
    init instanceof Response ||
    Object.getPrototypeOf(init) !== Object.prototype
  ) {
    return null
  }
  // Check Fetch & NextResponse init descriptors directly before any property
  // read so non-enumerable getters are never evaluated twice.
  const statusDesc = Object.getOwnPropertyDescriptor(init, 'status')
  if (statusDesc && !('value' in statusDesc)) return null
  const statusTextDesc = Object.getOwnPropertyDescriptor(init, 'statusText')
  if (statusTextDesc && !('value' in statusTextDesc)) return null
  const headersDesc = Object.getOwnPropertyDescriptor(init, 'headers')
  if (headersDesc && !('value' in headersDesc)) return null
  if (
    Object.getOwnPropertyDescriptor(init, 'url') ||
    Object.getOwnPropertyDescriptor(init, 'nextConfig')
  ) {
    return null
  }
  for (const key in init) {
    if (key !== 'status' && key !== 'statusText' && key !== 'headers') {
      return null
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
    return null
  }
  const rawStatusText = statusTextDesc ? statusTextDesc.value : undefined
  let statusText = ''
  if (rawStatusText !== undefined) {
    if (
      typeof rawStatusText !== 'string' ||
      !isValidFastStatusText(rawStatusText)
    ) {
      return null
    }
    statusText = rawStatusText
  }
  const headers = headersDesc ? headersDesc.value : undefined
  const headersInit = extractFastHeadersRecord(headers)
  if (headersInit === null) {
    return null
  }
  return { status, statusText, headersInit }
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
  res[INTERNALS] = new FastNextResponseInternals(
    init,
    new FastNextResponseState(
      rawBody,
      status,
      statusText,
      defaultContentType,
      headersInit
    )
  )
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
      typeof body === 'string'
    ) {
      const extracted = tryExtractFastNextInit(init)
      if (extracted !== null) {
        return createFastNextResponse<Body>(
          FastNextResponseProto,
          body,
          extracted.status,
          extracted.statusText,
          'text/plain;charset=UTF-8',
          extracted.headersInit,
          init
        )
      }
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
    return fast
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
    // `extractFastHeadersRecord` excludes `x-middleware-rewrite` and
    // `x-middleware-next` at construction time, so an unmaterialized fast
    // `NextResponse` has no middleware headers even with `headersInit`.
    return Boolean(fast && !fast.native && !fast.headers)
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
    if (process.env.NEXT_RUNTIME !== 'edge') {
      const extracted = tryExtractFastNextInit(init)
      if (extracted !== null) {
        const serialized = JSON.stringify(body)
        if (serialized === undefined) {
          throw new TypeError('Value is not JSON serializable')
        }
        return createFastNextResponse<JsonBody>(
          FastNextResponseProto,
          serialized,
          extracted.status,
          extracted.statusText,
          'application/json',
          extracted.headersInit,
          init ?? EMPTY_RESPONSE_INIT
        )
      }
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
  patchNativeResponsePrototype(
    NativeResponseCtor.prototype as unknown as Record<string | symbol, unknown>
  )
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
