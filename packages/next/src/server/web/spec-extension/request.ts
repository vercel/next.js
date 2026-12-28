import type { IncomingHttpHeaders, IncomingMessage } from 'node:http'
import type { I18NConfig } from '../../config-shared'
import { NextURL } from '../next-url'
import { fromNodeOutgoingHttpHeaders, validateURL } from '../utils'
import { RemovedUAError, RemovedPageError } from '../error'
import { RequestCookies } from './cookies'

export const INTERNALS = Symbol('internal request')

const NODE_INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom')
const NODE_HEADERS_STATE = Symbol('next.nodeHeadersState')
const HEADERS_MATERIALIZE_KEY = Symbol.for('next.headers.materialize')
// Shared across bundled and external copies of next/server so `new NextRequest(req)`
// can materialize a lazy Node request created by another module instance.
const LAZY_REQUEST_MATERIALIZE = Symbol.for('next.request.materialize')
const LAZY_REQUEST_FAST_PROTO = Symbol.for('next.request.fastProto')
const VALID_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

function isCleanHeaderValue(value: unknown): value is string {
  if (typeof value !== 'string') return false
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

function normalizeFetchMethod(method: string): string {
  switch (method) {
    case 'GET':
    case 'HEAD':
    case 'POST':
    case 'PUT':
    case 'DELETE':
    case 'OPTIONS':
      return method
    default: {
      const upper = method.toUpperCase()
      if (
        upper === 'GET' ||
        upper === 'HEAD' ||
        upper === 'POST' ||
        upper === 'PUT' ||
        upper === 'DELETE' ||
        upper === 'OPTIONS'
      ) {
        return upper
      }
      return method
    }
  }
}

type NodeHeadersState = {
  raw: IncomingHttpHeaders
  materialized: Headers | undefined
}

function materializeNodeHeaders(state: NodeHeadersState): Headers {
  if (!state.materialized) {
    state.materialized = fromNodeOutgoingHttpHeaders(state.raw)
  }
  return state.materialized
}

const NodeHeadersViewProto: Record<string | symbol, any> = Object.create(
  Headers.prototype
)
Object.defineProperties(NodeHeadersViewProto, {
  get: {
    configurable: true,
    writable: true,
    value(this: { [NODE_HEADERS_STATE]: NodeHeadersState }, name: string) {
      const state = this[NODE_HEADERS_STATE]
      if (state.materialized) return state.materialized.get(name)
      const lower = String(name).toLowerCase()
      if (!VALID_HEADER_NAME.test(lower)) {
        return materializeNodeHeaders(state).get(name)
      }
      if (!Object.prototype.hasOwnProperty.call(state.raw, lower)) return null
      const val = state.raw[lower]
      if (val === undefined) return null
      if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) {
          if (!isCleanHeaderValue(val[i])) {
            return materializeNodeHeaders(state).get(name)
          }
        }
        return val.join(lower === 'cookie' ? '; ' : ', ')
      }
      if (!isCleanHeaderValue(val)) {
        return materializeNodeHeaders(state).get(name)
      }
      return val
    },
  },
  has: {
    configurable: true,
    writable: true,
    value(this: { [NODE_HEADERS_STATE]: NodeHeadersState }, name: string) {
      const state = this[NODE_HEADERS_STATE]
      if (state.materialized) return state.materialized.has(name)
      const lower = String(name).toLowerCase()
      if (!VALID_HEADER_NAME.test(lower)) {
        return materializeNodeHeaders(state).has(name)
      }
      return (
        Object.prototype.hasOwnProperty.call(state.raw, lower) &&
        state.raw[lower] !== undefined
      )
    },
  },
  set: {
    configurable: true,
    writable: true,
    value(
      this: { [NODE_HEADERS_STATE]: NodeHeadersState },
      name: string,
      value: string
    ) {
      return materializeNodeHeaders(this[NODE_HEADERS_STATE]).set(name, value)
    },
  },
  append: {
    configurable: true,
    writable: true,
    value(
      this: { [NODE_HEADERS_STATE]: NodeHeadersState },
      name: string,
      value: string
    ) {
      return materializeNodeHeaders(this[NODE_HEADERS_STATE]).append(
        name,
        value
      )
    },
  },
  delete: {
    configurable: true,
    writable: true,
    value(this: { [NODE_HEADERS_STATE]: NodeHeadersState }, name: string) {
      return materializeNodeHeaders(this[NODE_HEADERS_STATE]).delete(name)
    },
  },
  getSetCookie: {
    configurable: true,
    writable: true,
    value(this: { [NODE_HEADERS_STATE]: NodeHeadersState }) {
      const state = this[NODE_HEADERS_STATE]
      if (state.materialized) return state.materialized.getSetCookie()
      const val = state.raw['set-cookie']
      if (val === undefined) return []
      return Array.isArray(val) ? [...val] : [val]
    },
  },
  forEach: {
    configurable: true,
    writable: true,
    value(
      this: { [NODE_HEADERS_STATE]: NodeHeadersState },
      callbackfn: (value: string, key: string, parent: Headers) => void,
      thisArg?: any
    ) {
      return materializeNodeHeaders(this[NODE_HEADERS_STATE]).forEach(
        (value, key) => {
          callbackfn.call(thisArg, value, key, this as unknown as Headers)
        }
      )
    },
  },
  [HEADERS_MATERIALIZE_KEY]: {
    configurable: true,
    writable: true,
    enumerable: false,
    value(this: { [NODE_HEADERS_STATE]: NodeHeadersState }) {
      return materializeNodeHeaders(this[NODE_HEADERS_STATE])
    },
  },
  entries: {
    configurable: true,
    writable: true,
    value(this: { [NODE_HEADERS_STATE]: NodeHeadersState }) {
      return materializeNodeHeaders(this[NODE_HEADERS_STATE]).entries()
    },
  },
  keys: {
    configurable: true,
    writable: true,
    value(this: { [NODE_HEADERS_STATE]: NodeHeadersState }) {
      return materializeNodeHeaders(this[NODE_HEADERS_STATE]).keys()
    },
  },
  values: {
    configurable: true,
    writable: true,
    value(this: { [NODE_HEADERS_STATE]: NodeHeadersState }) {
      return materializeNodeHeaders(this[NODE_HEADERS_STATE]).values()
    },
  },
  [Symbol.iterator]: {
    configurable: true,
    writable: true,
    value(this: { [NODE_HEADERS_STATE]: NodeHeadersState }) {
      return materializeNodeHeaders(this[NODE_HEADERS_STATE])[Symbol.iterator]()
    },
  },
  [NODE_INSPECT_CUSTOM]: {
    configurable: true,
    writable: true,
    enumerable: false,
    value(
      this: { [NODE_HEADERS_STATE]: NodeHeadersState },
      _depth: number,
      opts: unknown,
      inspect: (val: unknown, options?: unknown) => string
    ) {
      return inspect(materializeNodeHeaders(this[NODE_HEADERS_STATE]), opts)
    },
  },
})

function createNodeHeadersView(raw: IncomingHttpHeaders): Headers {
  const view = Object.create(NodeHeadersViewProto)
  view[NODE_HEADERS_STATE] = { raw, materialized: undefined }
  return view as Headers
}

type LazyNodeRequestState = {
  req: IncomingMessage
  body: ReadableStream | IncomingMessage | null
  method: string
  createSignal: () => AbortSignal
  signal: AbortSignal | undefined
  headers: Headers | undefined
  native: Request | undefined
}

function materializeLazyNodeRequest(
  internals: NextRequest[typeof INTERNALS]
): Request {
  const lazy = internals.lazyNode!
  if (!lazy.native) {
    const hadExistingSignal = lazy.signal !== undefined
    const signal = (lazy.signal ??= lazy.createSignal())
    const headersView = lazy.headers as
      | (Headers & { [NODE_HEADERS_STATE]?: NodeHeadersState })
      | undefined
    const headers = headersView
      ? headersView[NODE_HEADERS_STATE]
        ? materializeNodeHeaders(headersView[NODE_HEADERS_STATE])
        : headersView
      : fromNodeOutgoingHttpHeaders(lazy.req.headers)
    const init: RequestInit = {
      method: lazy.method,
      headers,
      duplex: 'half',
      signal,
    }
    if (
      lazy.method !== 'GET' &&
      lazy.method !== 'HEAD' &&
      lazy.body &&
      !signal.aborted
    ) {
      // @ts-expect-error - handled by undici
      init.body = lazy.body
    }
    const native = new Request(internals.url, init)
    lazy.native = native
    // Preserve signal identity if a caller already obtained `req.signal`
    // before materialization; otherwise adopt `native.signal`.
    if (!hadExistingSignal) {
      lazy.signal = native.signal
    }
    // Keep any already-exposed NodeHeadersViewProto backed by native.headers
    // so earlier `req.headers` references and `req.cookies` stay in sync.
    if (headersView && headersView[NODE_HEADERS_STATE]) {
      headersView[NODE_HEADERS_STATE].materialized = native.headers
    } else {
      lazy.headers = native.headers
    }
  }
  return lazy.native
}

export function createLazyNodeNextRequest(
  req: IncomingMessage,
  body: ReadableStream | IncomingMessage | null,
  url: string,
  createSignal: () => AbortSignal,
  methodOverride?: string
): NextRequest {
  const nextReq = Object.create(LazyNodeNextRequestProto) as NextRequest
  const cookieHeader = req.headers.cookie
  const rawMethod =
    methodOverride !== undefined ? methodOverride : req.method || 'GET'
  const method = normalizeFetchMethod(rawMethod)
  nextReq[INTERNALS] = {
    cookies: undefined,
    cookie:
      cookieHeader === undefined
        ? null
        : Array.isArray(cookieHeader)
          ? cookieHeader.join('; ')
          : cookieHeader,
    url,
    normalizeUrl: !process.env.__NEXT_NO_MIDDLEWARE_URL_NORMALIZE,
    nextUrl: undefined,
    lazyNode: {
      req,
      body,
      method,
      createSignal,
      signal: undefined,
      headers: undefined,
      native: undefined,
    },
  }
  return nextReq
}

/**
 * The headers of a request as `RequestCookies` uses them: it reads the
 * `cookie` header once, when it is constructed, and sets that header when a
 * cookie changes. The first read is answered with `cookie`; everything else
 * goes to `headers`.
 */
function withInitialCookie(headers: Headers, cookie: string | null): Headers {
  let initial = true
  const view: Pick<Headers, 'get' | 'set' | 'delete'> = {
    get(name) {
      if (initial && name === 'cookie') {
        initial = false
        return cookie
      }
      return headers.get(name)
    },
    set(name, value) {
      headers.set(name, value)
    },
    delete(name) {
      headers.delete(name)
    },
  }
  return view as Headers
}

function initializeNextUrl(
  internals: NextRequest[typeof INTERNALS],
  nextConfig?: RequestInit['nextConfig'],
  host?: string | null
) {
  const nextUrl = new NextURL(internals.url, {
    headers: host ? { host } : undefined,
    nextConfig,
  })
  // Snapshot the string before exposing the mutable NextURL to callers.
  if (internals.normalizeUrl) {
    internals.url = nextUrl.toString()
  }
  internals.nextUrl = nextUrl
  return nextUrl
}

/**
 * This class extends the [Web `Request` API](https://developer.mozilla.org/docs/Web/API/Request) with additional convenience methods.
 *
 * Read more: [Next.js Docs: `NextRequest`](https://nextjs.org/docs/app/api-reference/functions/next-request)
 */
export class NextRequest extends Request {
  /** @internal */
  [INTERNALS]: {
    /** Created when the cookies are first read. */
    cookies: RequestCookies | undefined
    /** The `cookie` header the request had when it was constructed. */
    cookie: string | null
    /** The original URL until NextURL normalizes it, if enabled. */
    url: string
    normalizeUrl: boolean
    nextUrl: NextURL | undefined
    lazyNode?: LazyNodeRequestState
  }

  constructor(input: URL | RequestInfo, init: RequestInit = {}) {
    const url =
      typeof input !== 'string' && 'url' in input ? input.url : String(input)

    validateURL(url)

    // node Request instance requires duplex option when a body
    // is present or it errors, we don't handle this for
    // Request being passed in since it would have already
    // errored if this wasn't configured
    if (process.env.NEXT_RUNTIME !== 'edge') {
      if (init.body && init.duplex !== 'half') {
        init.duplex = 'half'
      }
    }

    if (input instanceof Request) {
      const materialize = (
        input as NextRequest & {
          [LAZY_REQUEST_MATERIALIZE]?: () => Request
        }
      )[LAZY_REQUEST_MATERIALIZE]
      super(materialize ? materialize.call(input) : input, init)
    } else {
      super(url, init)
    }

    this[INTERNALS] = {
      cookies: undefined,
      cookie: this.headers.get('cookie'),
      url,
      normalizeUrl: !process.env.__NEXT_NO_MIDDLEWARE_URL_NORMALIZE,
      nextUrl: undefined,
    }

    // Analyze mutable config before it can change. Only domain locale
    // detection needs the original Host header.
    const nextConfig = init.nextConfig
    if (nextConfig) {
      initializeNextUrl(this[INTERNALS], nextConfig, this.headers.get('host'))
    }
  }

  [Symbol.for('edge-runtime.inspect.custom')]() {
    return {
      cookies: this.cookies,
      nextUrl: this.nextUrl,
      url: this.url,
      // rest of props come from Request
      bodyUsed: this.bodyUsed,
      cache: this.cache,
      credentials: this.credentials,
      destination: this.destination,
      headers: Object.fromEntries(this.headers),
      integrity: this.integrity,
      keepalive: this.keepalive,
      method: this.method,
      mode: this.mode,
      redirect: this.redirect,
      referrer: this.referrer,
      referrerPolicy: this.referrerPolicy,
      signal: this.signal,
    }
  }

  public get cookies() {
    const internals = this[INTERNALS]
    let cookies = internals.cookies
    if (cookies === undefined) {
      // The cookies are parsed when they are first read, not for every
      // request. They are the cookies of the request as it was constructed:
      // the header is taken then, so a change to `headers` in between does
      // not show, as before.
      cookies = internals.cookies = new RequestCookies(
        withInitialCookie(this.headers, internals.cookie)
      )
    }
    return cookies
  }

  public get nextUrl() {
    const internals = this[INTERNALS]
    return internals.nextUrl ?? initializeNextUrl(internals)
  }

  /**
   * @deprecated
   * `page` has been deprecated in favour of `URLPattern`.
   * Read more: https://nextjs.org/docs/messages/middleware-request-page
   */
  public get page() {
    throw new RemovedPageError()
  }

  /**
   * @deprecated
   * `ua` has been removed in favour of \`userAgent\` function.
   * Read more: https://nextjs.org/docs/messages/middleware-parse-user-agent
   */
  public get ua() {
    throw new RemovedUAError()
  }

  public get url() {
    const internals = this[INTERNALS]
    if (internals.nextUrl === undefined && internals.normalizeUrl) {
      initializeNextUrl(internals)
    }
    return internals.url
  }
}

// Dedicated prototype inheriting from NextRequest.prototype so normal
// `new NextRequest(...)` instances keep untouched native getters (both Node
// and Edge Runtime) while lazy Node requests get zero-branch fast getters and
// still satisfy `instanceof NextRequest && instanceof Request`.
const LazyNodeNextRequestProto: Record<string | symbol, any> = Object.create(
  NextRequest.prototype
)

Object.defineProperties(LazyNodeNextRequestProto, {
  method: {
    configurable: true,
    enumerable: true,
    get(this: NextRequest) {
      const lazy = this[INTERNALS].lazyNode!
      return lazy.native ? lazy.native.method : lazy.method
    },
  },
  headers: {
    configurable: true,
    enumerable: true,
    get(this: NextRequest) {
      const lazy = this[INTERNALS].lazyNode!
      if (lazy.headers) return lazy.headers
      if (lazy.native) return lazy.native.headers
      return (lazy.headers = createNodeHeadersView(lazy.req.headers))
    },
  },
  signal: {
    configurable: true,
    enumerable: true,
    get(this: NextRequest) {
      const lazy = this[INTERNALS].lazyNode!
      if (lazy.signal) return lazy.signal
      if (lazy.native) return lazy.native.signal
      return (lazy.signal = lazy.createSignal())
    },
  },
  body: {
    configurable: true,
    enumerable: true,
    get(this: NextRequest) {
      const lazy = this[INTERNALS].lazyNode!
      if (!lazy.native && (lazy.method === 'GET' || lazy.method === 'HEAD')) {
        return null
      }
      return materializeLazyNodeRequest(this[INTERNALS]).body
    },
  },
  bodyUsed: {
    configurable: true,
    enumerable: true,
    get(this: NextRequest) {
      const lazy = this[INTERNALS].lazyNode!
      return lazy.native ? lazy.native.bodyUsed : false
    },
  },
  cache: {
    configurable: true,
    enumerable: true,
    get(this: NextRequest) {
      const lazy = this[INTERNALS].lazyNode!
      return lazy.native ? lazy.native.cache : 'default'
    },
  },
  credentials: {
    configurable: true,
    enumerable: true,
    get(this: NextRequest) {
      const lazy = this[INTERNALS].lazyNode!
      return lazy.native ? lazy.native.credentials : 'same-origin'
    },
  },
  destination: {
    configurable: true,
    enumerable: true,
    get(this: NextRequest) {
      const lazy = this[INTERNALS].lazyNode!
      return lazy.native ? lazy.native.destination : ''
    },
  },
  integrity: {
    configurable: true,
    enumerable: true,
    get(this: NextRequest) {
      const lazy = this[INTERNALS].lazyNode!
      return lazy.native ? lazy.native.integrity : ''
    },
  },
  keepalive: {
    configurable: true,
    enumerable: true,
    get(this: NextRequest) {
      const lazy = this[INTERNALS].lazyNode!
      return lazy.native ? lazy.native.keepalive : false
    },
  },
  mode: {
    configurable: true,
    enumerable: true,
    get(this: NextRequest) {
      const lazy = this[INTERNALS].lazyNode!
      return lazy.native ? lazy.native.mode : 'cors'
    },
  },
  redirect: {
    configurable: true,
    enumerable: true,
    get(this: NextRequest) {
      const lazy = this[INTERNALS].lazyNode!
      return lazy.native ? lazy.native.redirect : 'follow'
    },
  },
  referrer: {
    configurable: true,
    enumerable: true,
    get(this: NextRequest) {
      const lazy = this[INTERNALS].lazyNode!
      return lazy.native ? lazy.native.referrer : 'about:client'
    },
  },
  referrerPolicy: {
    configurable: true,
    enumerable: true,
    get(this: NextRequest) {
      const lazy = this[INTERNALS].lazyNode!
      return lazy.native ? lazy.native.referrerPolicy : ''
    },
  },
  duplex: {
    configurable: true,
    enumerable: true,
    get(this: NextRequest) {
      const lazy = this[INTERNALS].lazyNode!
      return lazy.native
        ? (lazy.native as Request & { duplex?: string }).duplex
        : 'half'
    },
  },
  isReloadNavigation: {
    configurable: true,
    enumerable: true,
    get(this: NextRequest) {
      const lazy = this[INTERNALS].lazyNode!
      return lazy.native
        ? (lazy.native as Request & { isReloadNavigation?: boolean })
            .isReloadNavigation
        : false
    },
  },
  isHistoryNavigation: {
    configurable: true,
    enumerable: true,
    get(this: NextRequest) {
      const lazy = this[INTERNALS].lazyNode!
      return lazy.native
        ? (lazy.native as Request & { isHistoryNavigation?: boolean })
            .isHistoryNavigation
        : false
    },
  },
  [LAZY_REQUEST_MATERIALIZE]: {
    configurable: true,
    writable: true,
    enumerable: false,
    value(this: NextRequest) {
      return materializeLazyNodeRequest(this[INTERNALS])
    },
  },
  [LAZY_REQUEST_FAST_PROTO]: {
    configurable: true,
    writable: true,
    enumerable: false,
    value(this: NextRequest) {
      return this[INTERNALS]?.lazyNode ? LazyNodeNextRequestProto : undefined
    },
  },
  [NODE_INSPECT_CUSTOM]: {
    configurable: true,
    writable: true,
    enumerable: false,
    value(
      this: NextRequest,
      _depth: number,
      opts: unknown,
      inspect: (val: unknown, options?: unknown) => string
    ) {
      return inspect(materializeLazyNodeRequest(this[INTERNALS]), opts)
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
  'clone',
] as const) {
  if (
    typeof Request === 'function' &&
    Request.prototype &&
    typeof (Request.prototype as unknown as Record<string, unknown>)[method] !==
      'function'
  ) {
    continue
  }
  Object.defineProperty(LazyNodeNextRequestProto, method, {
    configurable: true,
    writable: true,
    enumerable: false,
    value(this: NextRequest, ...args: unknown[]) {
      const native = materializeLazyNodeRequest(this[INTERNALS])
      const fn = native[method] as (...fnArgs: unknown[]) => unknown
      return fn.apply(native, args)
    },
  })
}

// Forward any remaining runtime-specific Request.prototype getters/methods
// (e.g. undici extensions like textStream) by materializing on access so lazy
// requests never hit a native brand-check TypeError.
if (typeof Request === 'function' && Request.prototype) {
  const reqProto = Request.prototype as unknown as Record<string, unknown>
  for (const key of Object.getOwnPropertyNames(reqProto)) {
    if (
      key === 'constructor' ||
      key === 'url' ||
      Object.prototype.hasOwnProperty.call(LazyNodeNextRequestProto, key)
    ) {
      continue
    }
    const desc = Object.getOwnPropertyDescriptor(reqProto, key)
    if (!desc) continue
    if (typeof desc.get === 'function') {
      Object.defineProperty(LazyNodeNextRequestProto, key, {
        configurable: true,
        enumerable: desc.enumerable,
        get(this: NextRequest) {
          return (
            materializeLazyNodeRequest(this[INTERNALS]) as unknown as Record<
              string,
              unknown
            >
          )[key]
        },
      })
    } else if (typeof desc.value === 'function') {
      Object.defineProperty(LazyNodeNextRequestProto, key, {
        configurable: true,
        writable: true,
        enumerable: desc.enumerable,
        value(this: NextRequest, ...args: unknown[]) {
          const native = materializeLazyNodeRequest(
            this[INTERNALS]
          ) as unknown as Record<string, (...fnArgs: unknown[]) => unknown>
          return native[key].apply(native, args)
        },
      })
    }
  }
}

export interface RequestInit extends globalThis.RequestInit {
  nextConfig?: {
    basePath?: string
    i18n?: I18NConfig | null
    trailingSlash?: boolean
  }
  signal?: AbortSignal
  // see https://github.com/whatwg/fetch/pull/1457
  duplex?: 'half'
}
