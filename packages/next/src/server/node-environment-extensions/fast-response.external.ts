// Fast lazy Web Response implementation for the Node.js server runtime.
// Preserves the complete Web Fetch Response public API, instanceof checks,
// subclassing, status/header validation, and body consumption semantics while
// avoiding undici ReadableStream and Headers allocations until materialized.

import stream from 'node:stream'
import { inspect as nodeInspect, types, type InspectOptions } from 'node:util'

const isStreamDisturbed = (
  stream as typeof stream & {
    isDisturbed?: (s: ReadableStream) => boolean
  }
).isDisturbed

const NATIVE_RESPONSE_KEY = Symbol.for('next.nativeResponse')
const FAST_SEND_KEY = Symbol.for('next.response.fastSend')
const FAST_RESPONSE_INTEROP_KEY = Symbol.for('next.response.fastInterop')
const NATIVE_RESPONSE_PROTO_PATCHED_KEY = Symbol.for(
  'next.response.nativeProtoPatched'
)
const LINKED_HEADERS_MAP_KEY = Symbol.for('next.headers.linkedTargets')
const HEADERS_MATERIALIZE_KEY = Symbol.for('next.headers.materialize')
const LAZY_REQUEST_MATERIALIZE_KEY = Symbol.for('next.request.materialize')
const LAZY_REQUEST_FAST_PROTO_KEY = Symbol.for('next.request.fastProto')
const NODE_INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom')
const FAST_STATE_KEY = Symbol('next.fastResponse.state')

type FastResponseInterop = {
  proto: Record<string | symbol, unknown>
  materialize: (self: unknown) => Response
}

function ensureLinkedHeadersMap(): WeakMap<Headers, Headers> | undefined {
  if (typeof Headers !== 'function' || !Headers.prototype) return undefined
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

function patchNativeResponsePrototype(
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

export {}

const fastResponseGlobal = globalThis as typeof globalThis & {
  [NATIVE_RESPONSE_KEY]?: typeof Response
}

if (
  typeof Response === 'function' &&
  !fastResponseGlobal[NATIVE_RESPONSE_KEY]
) {
  const NativeResponse = Response
  fastResponseGlobal[NATIVE_RESPONSE_KEY] = NativeResponse

  const nativeProto = NativeResponse.prototype
  patchNativeResponsePrototype(
    nativeProto as unknown as Record<string | symbol, unknown>
  )
  ensureLinkedHeadersMap()
  const nativeStatusGet = Object.getOwnPropertyDescriptor(
    nativeProto,
    'status'
  )!.get!
  const nativeStatusTextGet = Object.getOwnPropertyDescriptor(
    nativeProto,
    'statusText'
  )!.get!
  const nativeOkGet = Object.getOwnPropertyDescriptor(nativeProto, 'ok')!.get!
  const nativeHeadersGet = Object.getOwnPropertyDescriptor(
    nativeProto,
    'headers'
  )!.get!
  const nativeBodyGet = Object.getOwnPropertyDescriptor(
    nativeProto,
    'body'
  )!.get!
  const nativeBodyUsedGet = Object.getOwnPropertyDescriptor(
    nativeProto,
    'bodyUsed'
  )!.get!
  const nativeTypeGet = Object.getOwnPropertyDescriptor(
    nativeProto,
    'type'
  )!.get!
  const nativeUrlGet = Object.getOwnPropertyDescriptor(nativeProto, 'url')!.get!
  const nativeRedirectedGet = Object.getOwnPropertyDescriptor(
    nativeProto,
    'redirected'
  )!.get!

  function isNullBodyStatus(status: number): boolean {
    return status === 101 || status === 204 || status === 205 || status === 304
  }

  function isValidStatusText(statusText: string): boolean {
    for (let i = 0; i < statusText.length; i++) {
      const c = statusText.charCodeAt(i)
      if (c > 255 || c === 127 || (c < 32 && c !== 9)) return false
    }
    return true
  }

  const VALID_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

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

  function isPlainHeadersRecord(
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

  function isFastInit(init: ResponseInit | undefined): boolean {
    if (init === undefined) return true
    if (
      typeof init !== 'object' ||
      init === null ||
      Object.getPrototypeOf(init) !== Object.prototype
    ) {
      return false
    }
    // Check Fetch init descriptors directly before any property read so
    // non-enumerable getters are never evaluated twice.
    const statusDesc = Object.getOwnPropertyDescriptor(init, 'status')
    if (statusDesc && !('value' in statusDesc)) return false
    const statusTextDesc = Object.getOwnPropertyDescriptor(init, 'statusText')
    if (statusTextDesc && !('value' in statusTextDesc)) return false
    const headersDesc = Object.getOwnPropertyDescriptor(init, 'headers')
    if (headersDesc && !('value' in headersDesc)) return false
    for (const key in init) {
      if (key !== 'status' && key !== 'statusText' && key !== 'headers') {
        return false
      }
    }
    const status = statusDesc ? statusDesc.value : undefined
    if (status !== undefined) {
      if (
        typeof status !== 'number' ||
        !Number.isInteger(status) ||
        status < 200 ||
        status > 599
      ) {
        return false
      }
    }
    const statusText = statusTextDesc ? statusTextDesc.value : undefined
    if (statusText !== undefined) {
      if (typeof statusText !== 'string' || !isValidStatusText(statusText)) {
        return false
      }
    }
    const headers = headersDesc ? headersDesc.value : undefined
    return isPlainHeadersRecord(headers)
  }

  type FastBody =
    | string
    | Uint8Array
    | ArrayBuffer
    | ReadableStream<Uint8Array>
    | null

  type FastState = {
    body: FastBody | undefined
    status: number
    statusText: string
    defaultContentType: string | undefined
    headersInit: Record<string, string> | undefined
    headers: Headers | undefined
    native: Response | undefined
    used: boolean
  }

  const typedArrayBufferGet = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(Uint8Array.prototype),
    'buffer'
  )!.get!

  function isFastBody(body: BodyInit | null | undefined): boolean {
    if (body === undefined || body === null) return true
    if (typeof body === 'string') return true
    if (body instanceof Uint8Array) {
      // Native Fetch BodyInit only treats ArrayBuffer-backed (non-shared) views
      // as BufferSource; SharedArrayBuffer-backed views fall through to USVString
      // conversion. Delegate shared, detached, or resizable buffers to NativeResponse.
      const buf = typedArrayBufferGet.call(body) as ArrayBufferLike & {
        detached?: boolean
        resizable?: boolean
      }
      return types.isArrayBuffer(buf) && !buf.detached && !buf.resizable
    }
    if (body instanceof ArrayBuffer) {
      const ab = body as ArrayBuffer & {
        detached?: boolean
        resizable?: boolean
      }
      return !ab.detached && !ab.resizable
    }
    if (body instanceof ReadableStream) {
      // Delegate locked or already-disturbed streams to NativeResponse so the
      // Fetch spec TypeError is thrown synchronously at construction time.
      return !body.locked && !(isStreamDisturbed?.(body) ?? false)
    }
    return false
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

  function ensureHeaders(st: FastState): Headers {
    if (st.headers) return st.headers
    if (st.native) return st.native.headers
    const h = st.headersInit ? new Headers(st.headersInit) : new Headers()
    if (st.defaultContentType && !h.has('content-type')) {
      h.set('content-type', st.defaultContentType)
    }
    st.headers = h
    return h
  }

  function isUnderlyingStreamDisturbed(st: FastState): boolean {
    return (
      st.body instanceof ReadableStream && Boolean(isStreamDisturbed?.(st.body))
    )
  }

  function isUnderlyingStreamUnusable(st: FastState): boolean {
    return (
      st.body instanceof ReadableStream &&
      (st.body.locked || Boolean(isStreamDisturbed?.(st.body)))
    )
  }

  function materialize(st: FastState): Response {
    if (st.native) return st.native
    // A temporarily locked but undisturbed ReadableStream can still become
    // readable once the caller releases the reader lock; never replace it with
    // a drained placeholder.
    if (
      !st.used &&
      st.body instanceof ReadableStream &&
      st.body.locked &&
      !isUnderlyingStreamDisturbed(st)
    ) {
      throw new TypeError('Body is unusable: Body has already been read')
    }
    const hadExistingHeaders = st.headers !== undefined
    const headers = ensureHeaders(st)
    // Never pass a disturbed/consumed body to NativeResponse, which would throw
    // synchronously. When a non-null body was consumed, drain a placeholder
    // body so the materialized native Response stays consumed.
    const streamDisturbed = isUnderlyingStreamDisturbed(st)
    const needsConsumedPlaceholder =
      (st.used ||
        (streamDisturbed && st.body !== null && st.body !== undefined)) &&
      !isNullBodyStatus(st.status)
    const rawBody =
      st.used || streamDisturbed
        ? needsConsumedPlaceholder
          ? ''
          : null
        : st.body
    const native = new NativeResponse(
      rawBody === undefined ? null : (rawBody as BodyInit | null),
      {
        status: st.status,
        statusText: st.statusText,
        headers,
      }
    )
    if (needsConsumedPlaceholder) {
      void native.arrayBuffer().catch(() => {})
    }
    st.native = native
    st.body = undefined
    st.headersInit = undefined
    if (!hadExistingHeaders) {
      st.headers = native.headers
    } else {
      linkHeaders(headers, native.headers)
    }
    return native
  }

  const INTERNAL_CONSTRUCT = Symbol('next.fastResponse.internal')

  class FastResponse {
    [FAST_STATE_KEY]?: FastState

    constructor(body?: BodyInit | null, init?: ResponseInit) {
      // Subclasses (including NextResponse and userland `class X extends Response`)
      // receive a real native Response instance with no FAST_STATE_KEY.
      if (new.target !== FastResponse) {
        return Reflect.construct(
          NativeResponse,
          arguments,
          new.target
        ) as unknown as FastResponse
      }

      if (body === (INTERNAL_CONSTRUCT as unknown)) {
        const cfg = init as unknown as {
          body: string
          status: number
          statusText: string
          headersInit: Record<string, string> | undefined
        }
        this[FAST_STATE_KEY] = {
          body: cfg.body,
          status: cfg.status,
          statusText: cfg.statusText,
          defaultContentType: 'application/json',
          headersInit: cfg.headersInit,
          headers: undefined,
          native: undefined,
          used: false,
        }
        return
      }

      if (isFastInit(init) && isFastBody(body)) {
        const status = init?.status ?? 200
        const hasBody = body !== undefined && body !== null
        if (hasBody && isNullBodyStatus(status)) {
          // Delegate to native Response so exact Fetch spec TypeError is thrown.
          const native = new NativeResponse(body, init)
          this[FAST_STATE_KEY] = {
            body: undefined,
            status: native.status,
            statusText: native.statusText,
            defaultContentType: undefined,
            headersInit: undefined,
            headers: undefined,
            native,
            used: false,
          }
          return
        }
        const headersInit = init?.headers as Record<string, string> | undefined
        // Fetch 'extract a body' copies BufferSource bytes at construction time
        // so later caller mutations or buffer detaches cannot affect the body.
        let storedBody: FastBody
        if (!hasBody) {
          storedBody = null
        } else if (body instanceof Uint8Array) {
          try {
            storedBody = new Uint8Array(body)
          } catch {
            return new NativeResponse(body, init) as unknown as FastResponse
          }
        } else if (body instanceof ArrayBuffer) {
          try {
            storedBody = new Uint8Array(body.slice(0))
          } catch {
            return new NativeResponse(body, init) as unknown as FastResponse
          }
        } else {
          storedBody = body as FastBody
        }
        this[FAST_STATE_KEY] = {
          body: storedBody,
          status,
          statusText: init?.statusText ?? '',
          defaultContentType:
            typeof body === 'string' ? 'text/plain;charset=UTF-8' : undefined,
          headersInit: headersInit ? { ...headersInit } : undefined,
          headers: undefined,
          native: undefined,
          used: false,
        }
        return
      }

      // Non-trivial init or exotic body (Blob, FormData, URLSearchParams, etc.)
      return new NativeResponse(body, init) as unknown as FastResponse
    }

    static [Symbol.hasInstance](val: unknown): boolean {
      if (this.prototype === FastResponse.prototype) {
        return val instanceof NativeResponse
      }
      return Object.prototype.isPrototypeOf.call(this.prototype, val as object)
    }

    static json(data: unknown, init?: ResponseInit): Response {
      if (this === FastResponse) {
        if (init === undefined) {
          const serialized = JSON.stringify(data)
          if (serialized === undefined) {
            throw new TypeError('The data is not JSON serializable')
          }
          const res = Object.create(FastResponse.prototype) as FastResponse
          res[FAST_STATE_KEY] = {
            body: serialized,
            status: 200,
            statusText: '',
            defaultContentType: 'application/json',
            headersInit: undefined,
            headers: undefined,
            native: undefined,
            used: false,
          }
          return res as unknown as Response
        }
        if (isFastInit(init)) {
          const status = init.status ?? 200
          if (!isNullBodyStatus(status)) {
            // Snapshot Fetch init fields before JSON.stringify invokes toJSON().
            const statusText = init.statusText ?? ''
            const headersInit = init.headers as
              | Record<string, string>
              | undefined
            const copiedHeaders = headersInit ? { ...headersInit } : undefined
            const serialized = JSON.stringify(data)
            if (serialized === undefined) {
              throw new TypeError('The data is not JSON serializable')
            }
            const res = Object.create(FastResponse.prototype) as FastResponse
            res[FAST_STATE_KEY] = {
              body: serialized,
              status,
              statusText,
              defaultContentType: 'application/json',
              headersInit: copiedHeaders,
              headers: undefined,
              native: undefined,
              used: false,
            }
            return res as unknown as Response
          }
        }
      }
      return NativeResponse.json(data, init)
    }

    get status(): number {
      const st = this[FAST_STATE_KEY]
      if (!st) return nativeStatusGet.call(this)
      return st.native ? st.native.status : st.status
    }

    get statusText(): string {
      const st = this[FAST_STATE_KEY]
      if (!st) return nativeStatusTextGet.call(this)
      return st.native ? st.native.statusText : st.statusText
    }

    get ok(): boolean {
      const st = this[FAST_STATE_KEY]
      if (!st) return nativeOkGet.call(this)
      const s = st.native ? st.native.status : st.status
      return s >= 200 && s < 300
    }

    get headers(): Headers {
      const st = this[FAST_STATE_KEY]
      if (!st) return nativeHeadersGet.call(this)
      return ensureHeaders(st)
    }

    get body(): ReadableStream<Uint8Array<ArrayBuffer>> | null {
      const st = this[FAST_STATE_KEY]
      if (!st) return nativeBodyGet.call(this)
      if (
        st.body instanceof ReadableStream &&
        (st.used || isUnderlyingStreamUnusable(st))
      ) {
        return st.body as ReadableStream<Uint8Array<ArrayBuffer>>
      }
      return materialize(st).body
    }

    get bodyUsed(): boolean {
      const st = this[FAST_STATE_KEY]
      if (!st) return nativeBodyUsedGet.call(this)
      if (st.used) return true
      if (st.native) return st.native.bodyUsed
      return isUnderlyingStreamDisturbed(st)
    }

    get type(): ResponseType {
      const st = this[FAST_STATE_KEY]
      if (!st) return nativeTypeGet.call(this)
      return st.native ? st.native.type : 'default'
    }

    get url(): string {
      const st = this[FAST_STATE_KEY]
      if (!st) return nativeUrlGet.call(this)
      return st.native ? st.native.url : ''
    }

    get redirected(): boolean {
      const st = this[FAST_STATE_KEY]
      if (!st) return nativeRedirectedGet.call(this)
      return st.native ? st.native.redirected : false
    }

    arrayBuffer(): Promise<ArrayBuffer> {
      const st = this[FAST_STATE_KEY]
      if (!st) return nativeProto.arrayBuffer.call(this)
      if (st.used || isUnderlyingStreamUnusable(st)) {
        return Promise.reject(
          new TypeError('Body is unusable: Body has already been read')
        )
      }
      return materialize(st).arrayBuffer()
    }

    blob(): Promise<Blob> {
      const st = this[FAST_STATE_KEY]
      if (!st) return nativeProto.blob.call(this)
      if (st.used || isUnderlyingStreamUnusable(st)) {
        return Promise.reject(
          new TypeError('Body is unusable: Body has already been read')
        )
      }
      const native = materialize(st)
      if (st.headers && st.headers !== native.headers) {
        syncHeadersTo(st.headers, native.headers)
      }
      return native.blob()
    }

    formData(): Promise<FormData> {
      const st = this[FAST_STATE_KEY]
      if (!st) return nativeProto.formData.call(this)
      if (st.used || isUnderlyingStreamUnusable(st)) {
        return Promise.reject(
          new TypeError('Body is unusable: Body has already been read')
        )
      }
      const native = materialize(st)
      if (st.headers && st.headers !== native.headers) {
        syncHeadersTo(st.headers, native.headers)
      }
      return native.formData()
    }

    json(): Promise<any> {
      const st = this[FAST_STATE_KEY]
      if (!st) return nativeProto.json.call(this)
      if (st.used || isUnderlyingStreamUnusable(st)) {
        return Promise.reject(
          new TypeError('Body is unusable: Body has already been read')
        )
      }
      return materialize(st).json()
    }

    text(): Promise<string> {
      const st = this[FAST_STATE_KEY]
      if (!st) return nativeProto.text.call(this)
      if (st.used || isUnderlyingStreamUnusable(st)) {
        return Promise.reject(
          new TypeError('Body is unusable: Body has already been read')
        )
      }
      return materialize(st).text()
    }

    clone(): Response {
      const st = this[FAST_STATE_KEY]
      if (!st) return nativeProto.clone.call(this)
      if (st.used || isUnderlyingStreamUnusable(st)) {
        throw new TypeError('Response.clone: Body has already been consumed.')
      }
      const native = materialize(st)
      if (st.headers && st.headers !== native.headers) {
        syncHeadersTo(st.headers, native.headers)
      }
      return native.clone()
    }

    [FAST_SEND_KEY]() {
      if (!Object.prototype.hasOwnProperty.call(this, FAST_STATE_KEY)) {
        return undefined
      }
      const st = this[FAST_STATE_KEY]
      if (
        !st ||
        st.native !== undefined ||
        st.used ||
        isUnderlyingStreamUnusable(st) ||
        Object.prototype.hasOwnProperty.call(this, 'body') ||
        Object.prototype.hasOwnProperty.call(this, 'status') ||
        Object.prototype.hasOwnProperty.call(this, 'statusText') ||
        Object.prototype.hasOwnProperty.call(this, 'headers')
      ) {
        return undefined
      }
      const raw = st.body
      if (raw instanceof ReadableStream) {
        return {
          status: st.status,
          statusText: st.statusText,
          rawBody: undefined,
          rawStream: raw,
          defaultContentType: st.defaultContentType,
          headers: st.headers,
          headersInit: st.headersInit,
          markUsed: () => {
            st.used = true
          },
        }
      }
      const rawBody =
        raw instanceof ArrayBuffer
          ? new Uint8Array(raw)
          : raw === undefined
            ? null
            : raw
      return {
        status: st.status,
        statusText: st.statusText,
        rawBody,
        rawStream: undefined,
        defaultContentType: st.defaultContentType,
        headers: st.headers,
        headersInit: st.headersInit,
        markUsed: () => {
          if (rawBody !== null) {
            st.used = true
            st.body = undefined
          }
        },
      }
    }

    [FAST_RESPONSE_INTEROP_KEY](): FastResponseInterop | undefined {
      return this[FAST_STATE_KEY] ? fastResponseInterop : undefined
    }

    [NODE_INSPECT_CUSTOM](
      depth: number,
      opts: InspectOptions | undefined,
      inspectFn?: (val: unknown, options?: InspectOptions) => string
    ): string {
      const st = this[FAST_STATE_KEY]
      if (!st) {
        const nativeInspect = (
          nativeProto as unknown as Record<
            symbol,
            ((...args: unknown[]) => string) | undefined
          >
        )[NODE_INSPECT_CUSTOM]
        if (typeof nativeInspect === 'function') {
          return nativeInspect.call(this, depth, opts, inspectFn)
        }
        const format = typeof inspectFn === 'function' ? inspectFn : nodeInspect
        return format(this, { ...opts, customInspect: false })
      }
      const format = typeof inspectFn === 'function' ? inspectFn : nodeInspect
      const inspectOpts: InspectOptions | undefined =
        opts && typeof opts === 'object'
          ? { ...opts, depth: opts.depth === null ? 2 : opts.depth }
          : opts
      // Read via public getters so temporarily locked ReadableStream bodies
      // return the original stream without materializing or consuming it.
      return `Response ${format(
        {
          status: this.status,
          statusText: this.statusText,
          headers: this.headers,
          body: this.body,
          bodyUsed: this.bodyUsed,
          ok: this.ok,
          redirected: this.redirected,
          type: this.type,
          url: this.url,
        },
        inspectOpts
      )}`
    }
  }

  const fastResponseInterop: FastResponseInterop = {
    proto: FastResponse.prototype as unknown as Record<
      string | symbol,
      unknown
    >,
    materialize(self: unknown): Response {
      const st = (self as FastResponse)[FAST_STATE_KEY]!
      const native = materialize(st)
      if (st.headers && st.headers !== native.headers) {
        syncHeadersTo(st.headers, native.headers)
      }
      return native
    },
  }

  if (
    typeof (nativeProto as unknown as Record<string, unknown>).bytes ===
    'function'
  ) {
    Object.defineProperty(FastResponse.prototype, 'bytes', {
      configurable: true,
      writable: true,
      enumerable: true,
      value(this: FastResponse): Promise<Uint8Array<ArrayBuffer>> {
        const st = this[FAST_STATE_KEY]
        if (!st) return nativeProto.bytes.call(this)
        if (st.used || isUnderlyingStreamUnusable(st)) {
          return Promise.reject(
            new TypeError('Body is unusable: Body has already been read')
          )
        }
        return materialize(st).bytes()
      },
    })
  }

  if (
    typeof (nativeProto as unknown as Record<string, unknown>).textStream ===
    'function'
  ) {
    Object.defineProperty(FastResponse.prototype, 'textStream', {
      configurable: true,
      writable: true,
      enumerable: true,
      value(this: FastResponse) {
        const st = this[FAST_STATE_KEY]
        if (!st) {
          return (
            nativeProto as unknown as { textStream: () => unknown }
          ).textStream.call(this)
        }
        if (st.used || isUnderlyingStreamUnusable(st)) {
          throw new TypeError('Body is unusable: Body has already been read')
        }
        return (
          materialize(st) as unknown as { textStream: () => unknown }
        ).textStream()
      },
    })
  }

  // Match WebIDL enumerability on NativeResponse.prototype (ES class getters
  // and methods default to enumerable: false).
  for (const key of Object.getOwnPropertyNames(FastResponse.prototype)) {
    if (key === 'constructor') continue
    const nativeDesc = Object.getOwnPropertyDescriptor(nativeProto, key)
    const fastDesc = Object.getOwnPropertyDescriptor(
      FastResponse.prototype,
      key
    )
    if (
      nativeDesc &&
      fastDesc &&
      fastDesc.enumerable !== nativeDesc.enumerable
    ) {
      Object.defineProperty(FastResponse.prototype, key, {
        ...fastDesc,
        enumerable: nativeDesc.enumerable,
      })
    }
  }

  Object.setPrototypeOf(FastResponse, NativeResponse)
  Object.setPrototypeOf(FastResponse.prototype, nativeProto)
  Object.defineProperty(FastResponse, 'name', { value: 'Response' })

  globalThis.Response = FastResponse as unknown as typeof Response

  // Unwrap lazy Node NextRequest instances passed directly to native
  // `new Request(req)` or `fetch(req)` so undici receives a branded Request.
  if (typeof globalThis.Request === 'function') {
    const NativeRequest = globalThis.Request
    globalThis.Request = new Proxy(NativeRequest, {
      construct(target, args, newTarget) {
        const first = args[0]
        if (
          typeof first === 'object' &&
          first !== null &&
          typeof (first as Record<symbol, unknown>)[
            LAZY_REQUEST_MATERIALIZE_KEY
          ] === 'function'
        ) {
          const nextArgs = args.slice()
          nextArgs[0] = (first as Record<symbol, () => Request>)[
            LAZY_REQUEST_MATERIALIZE_KEY
          ]()
          return Reflect.construct(target, nextArgs, newTarget)
        }
        return Reflect.construct(target, args, newTarget)
      },
    })

    // Also handle direct `Request.prototype.<method|getter>.call(lazyReq)` calls
    // across every own property on NativeRequest.prototype (including Node/undici
    // getters like duplex, isReloadNavigation, isHistoryNavigation). Check lazy
    // request symbols before calling origGet so runtimes where native getters
    // return undefined instead of throwing (e.g. undici v5/v6 signal on Node 20/22)
    // still dispatch to LazyNodeNextRequestProto.
    const nativeReqProto = NativeRequest.prototype as unknown as Record<
      string,
      unknown
    >
    for (const key of Object.getOwnPropertyNames(nativeReqProto)) {
      if (key === 'constructor') continue
      const desc = Object.getOwnPropertyDescriptor(nativeReqProto, key)
      if (!desc || !desc.configurable) continue
      if (typeof desc.get === 'function') {
        const origGet = desc.get
        Object.defineProperty(nativeReqProto, key, {
          configurable: true,
          enumerable: desc.enumerable,
          get(this: unknown) {
            if (typeof this === 'object' && this !== null) {
              const getFastProto = (this as Record<symbol, unknown>)[
                LAZY_REQUEST_FAST_PROTO_KEY
              ]
              if (typeof getFastProto === 'function') {
                const fastProto = (
                  getFastProto as () =>
                    | Record<string | symbol, unknown>
                    | undefined
                ).call(this)
                if (fastProto) {
                  const fastDesc = Object.getOwnPropertyDescriptor(
                    fastProto,
                    key
                  )
                  if (typeof fastDesc?.get === 'function') {
                    return fastDesc.get.call(this)
                  }
                }
              }
              const mat = (this as Record<symbol, unknown>)[
                LAZY_REQUEST_MATERIALIZE_KEY
              ]
              if (typeof mat === 'function') {
                return origGet.call((mat as () => Request).call(this))
              }
            }
            return origGet.call(this)
          },
        })
      } else if (typeof desc.value === 'function') {
        const origMethod = desc.value as (...args: unknown[]) => unknown
        Object.defineProperty(nativeReqProto, key, {
          configurable: true,
          writable: true,
          enumerable: desc.enumerable,
          value(this: unknown, ...args: unknown[]) {
            const mat =
              typeof this === 'object' && this !== null
                ? (this as Record<symbol, unknown>)[
                    LAZY_REQUEST_MATERIALIZE_KEY
                  ]
                : undefined
            if (typeof mat === 'function') {
              return origMethod.apply((mat as () => Request).call(this), args)
            }
            return origMethod.apply(this, args)
          },
        })
      }
    }
  }

  if (typeof globalThis.fetch === 'function') {
    const NativeFetch = globalThis.fetch
    globalThis.fetch = new Proxy(NativeFetch, {
      apply(target, thisArg, args) {
        const first = args[0]
        if (
          typeof first === 'object' &&
          first !== null &&
          typeof (first as Record<symbol, unknown>)[
            LAZY_REQUEST_MATERIALIZE_KEY
          ] === 'function'
        ) {
          const nextArgs = args.slice()
          nextArgs[0] = (first as Record<symbol, () => Request>)[
            LAZY_REQUEST_MATERIALIZE_KEY
          ]()
          return Reflect.apply(target, thisArg, nextArgs)
        }
        return Reflect.apply(target, thisArg, args)
      },
    })
  }
}
