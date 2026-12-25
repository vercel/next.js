// This file should be imported before any others. It sets up the environment
// for later imports to work properly.

// expose AsyncLocalStorage on global for react usage if it isn't already provided by the environment
const NODE_ASYNC_HOOKS_SYMBOL = Symbol.for('@next/node-async-hooks')
const NATIVE_SERVER_RESPONSE_SYMBOL = Symbol.for('@next/native-server-response')
const asyncHooks = require('async_hooks') as typeof import('async_hooks')
const nodeHttp = require('node:http') as typeof import('node:http')
const diagnosticsChannel =
  require('node:diagnostics_channel') as typeof import('node:diagnostics_channel')

export type NativeServerResponseBaseline = {
  ServerResponse: typeof nodeHttp.ServerResponse
  writeHead: typeof nodeHttp.ServerResponse.prototype.writeHead | null
  end: typeof nodeHttp.ServerResponse.prototype.end | null
  setHeader: typeof nodeHttp.ServerResponse.prototype.setHeader | null
  appendHeader: typeof nodeHttp.ServerResponse.prototype.appendHeader | null
  responseFinishChannel: ReturnType<typeof diagnosticsChannel.channel>
  requestStartChannel: ReturnType<typeof diagnosticsChannel.channel>
}

const globalWithAsyncHooks = globalThis as typeof globalThis & {
  AsyncLocalStorage?: typeof asyncHooks.AsyncLocalStorage
  [NODE_ASYNC_HOOKS_SYMBOL]?: {
    AsyncLocalStorage: typeof asyncHooks.AsyncLocalStorage
    AsyncResource: typeof asyncHooks.AsyncResource
  }
  [NATIVE_SERVER_RESPONSE_SYMBOL]?: NativeServerResponseBaseline
}

function getProtoDataMethod<T extends object, K extends keyof T>(
  proto: T,
  key: K
): T[K] | null {
  for (
    let cur: object | null = proto;
    cur !== null;
    cur = Object.getPrototypeOf(cur)
  ) {
    const desc = Object.getOwnPropertyDescriptor(cur, key)
    if (desc) {
      return 'value' in desc && typeof desc.value === 'function'
        ? (desc.value as T[K])
        : null
    }
  }
  return null
}

function isUnmodifiedNativeMethod(
  fn: unknown,
  expectedName: string,
  expectedLength: number,
  headerPattern: RegExp,
  requiredTokens: readonly string[]
): boolean {
  if (
    typeof fn !== 'function' ||
    fn.name !== expectedName ||
    fn.length !== expectedLength ||
    Reflect.ownKeys(fn).length > 3
  ) {
    return false
  }
  let src: string
  try {
    src = Function.prototype.toString.call(fn)
  } catch {
    return false
  }
  if (!headerPattern.test(src)) {
    return false
  }
  for (let i = 0; i < requiredTokens.length; i++) {
    if (!src.includes(requiredTokens[i])) {
      return false
    }
  }
  return true
}

function verifyNativeServerResponseBaseline(): NativeServerResponseBaseline {
  const proto = nodeHttp.ServerResponse.prototype
  const rawWriteHead = getProtoDataMethod(proto, 'writeHead')
  const rawEnd = getProtoDataMethod(proto, 'end')
  const rawSetHeader = getProtoDataMethod(proto, 'setHeader')
  const rawAppendHeader = getProtoDataMethod(proto, 'appendHeader')

  return {
    ServerResponse: nodeHttp.ServerResponse,
    writeHead: isUnmodifiedNativeMethod(
      rawWriteHead,
      'writeHead',
      3,
      /^function writeHead\(statusCode,\s*reason,\s*obj\)\s*\{/,
      ['this[kOutHeaders]', 'this._storeHeader(']
    )
      ? rawWriteHead
      : null,
    end: isUnmodifiedNativeMethod(
      rawEnd,
      'end',
      3,
      /^function end\(chunk,\s*encoding,\s*callback\)\s*\{/,
      ['this[kBytesWritten]', 'this[kCorked]', 'this._implicitHeader()']
    )
      ? rawEnd
      : null,
    setHeader: isUnmodifiedNativeMethod(
      rawSetHeader,
      'setHeader',
      2,
      /^function setHeader\(name,\s*value\)\s*\{/,
      ['kOutHeaders', 'ERR_HTTP_HEADERS_SENT']
    )
      ? rawSetHeader
      : null,
    appendHeader: isUnmodifiedNativeMethod(
      rawAppendHeader,
      'appendHeader',
      2,
      /^function appendHeader\(name,\s*value\)\s*\{/,
      ['kOutHeaders', 'ERR_HTTP_HEADERS_SENT']
    )
      ? rawAppendHeader
      : null,
    responseFinishChannel: diagnosticsChannel.channel(
      'http.server.response.finish'
    ),
    requestStartChannel: diagnosticsChannel.channel(
      'http.server.request.start'
    ),
  }
}

if (typeof globalWithAsyncHooks.AsyncLocalStorage !== 'function') {
  globalWithAsyncHooks.AsyncLocalStorage = asyncHooks.AsyncLocalStorage
}

globalWithAsyncHooks[NODE_ASYNC_HOOKS_SYMBOL] = {
  AsyncLocalStorage: asyncHooks.AsyncLocalStorage,
  AsyncResource: asyncHooks.AsyncResource,
}

// Verify and capture Node's unmodified ServerResponse methods. Preloaded
// instrumentation (--require / --import) may have already patched the
// prototype before Next.js loads, in which case native verification fails
// closed (null) and Next.js retains eager header mutation.
if (globalWithAsyncHooks[NATIVE_SERVER_RESPONSE_SYMBOL] === undefined) {
  globalWithAsyncHooks[NATIVE_SERVER_RESPONSE_SYMBOL] =
    verifyNativeServerResponseBaseline()
}

export function canDeferServerResponseHeaders(
  res: import('node:http').ServerResponse
): boolean {
  const baseline = globalWithAsyncHooks[NATIVE_SERVER_RESPONSE_SYMBOL]
  return (
    baseline !== undefined &&
    baseline.writeHead !== null &&
    res.writeHead === baseline.writeHead &&
    baseline.end !== null &&
    res.end === baseline.end &&
    baseline.setHeader !== null &&
    res.setHeader === baseline.setHeader &&
    baseline.appendHeader !== null &&
    res.appendHeader === baseline.appendHeader &&
    !baseline.responseFinishChannel.hasSubscribers &&
    !baseline.requestStartChannel.hasSubscribers &&
    res.listenerCount('finish') <= 1 &&
    res.listenerCount('close') === 0
  )
}

if (typeof globalThis.WebSocket !== 'function') {
  Object.defineProperty(globalThis, 'WebSocket', {
    configurable: true,
    get() {
      return (
        require('next/dist/compiled/ws') as typeof import('next/dist/compiled/ws')
      ).WebSocket
    },
    set(value) {
      Object.defineProperty(globalThis, 'WebSocket', {
        configurable: true,
        writable: true,
        value,
      })
    },
  })
}
