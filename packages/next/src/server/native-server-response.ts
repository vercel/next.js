import type { ServerResponse } from 'node:http'

const NATIVE_SERVER_RESPONSE_SYMBOL = Symbol.for('@next/native-server-response')

export type NativeServerResponseBaseline = {
  ServerResponse: typeof ServerResponse
  writeHead: ServerResponse['writeHead'] | null
  end: ServerResponse['end'] | null
  setHeader: ServerResponse['setHeader'] | null
  appendHeader: ServerResponse['appendHeader'] | null
  requestStartChannel: { readonly hasSubscribers: boolean }
  responseCreatedChannel: { readonly hasSubscribers: boolean }
  responseFinishChannel: { readonly hasSubscribers: boolean }
}

export const NATIVE_SERVER_RESPONSE_METHOD_TOKENS = {
  writeHead: ['ERR_HTTP_HEADERS_SENT', 'this._storeHeader('],
  end: ['ERR_STREAM_WRITE_AFTER_END', 'this._implicitHeader()'],
  setHeader: ['ERR_HTTP_HEADERS_SENT', 'kOutHeaders'],
  appendHeader: ['ERR_HTTP_HEADERS_SENT', 'kOutHeaders'],
} as const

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

/**
 * Verifies that a ServerResponse / OutgoingMessage prototype method is Node's
 * unmodified built-in implementation rather than a wrapper installed before
 * Next.js loaded (for example via `--require` or `--import`). Uses stable Node
 * error-code and internal-helper identifiers present across Node 20–26 and
 * fails closed (`false`) if a future Node release changes the implementation.
 */
export function isUnmodifiedNativeServerResponseMethod(
  fn: unknown,
  expectedName: string,
  requiredTokens: readonly string[]
): boolean {
  if (
    typeof fn !== 'function' ||
    fn.name !== expectedName ||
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
  if (!src.startsWith(`function ${expectedName}(`)) {
    return false
  }
  for (let i = 0; i < requiredTokens.length; i++) {
    if (!src.includes(requiredTokens[i])) {
      return false
    }
  }
  return true
}

export function getNativeServerResponseBaseline(): NativeServerResponseBaseline {
  const globalWithBaseline = globalThis as typeof globalThis & {
    [NATIVE_SERVER_RESPONSE_SYMBOL]?: NativeServerResponseBaseline
  }
  const existing = globalWithBaseline[NATIVE_SERVER_RESPONSE_SYMBOL]
  if (existing !== undefined) {
    return existing
  }

  const nodeHttp = require('node:http') as typeof import('node:http')
  const diagnosticsChannel =
    require('node:diagnostics_channel') as typeof import('node:diagnostics_channel')
  const proto = nodeHttp.ServerResponse.prototype

  const rawWriteHead = getProtoDataMethod(proto, 'writeHead')
  const rawEnd = getProtoDataMethod(proto, 'end')
  const rawSetHeader = getProtoDataMethod(proto, 'setHeader')
  const rawAppendHeader = getProtoDataMethod(proto, 'appendHeader')

  const baseline: NativeServerResponseBaseline = {
    ServerResponse: nodeHttp.ServerResponse,
    writeHead: isUnmodifiedNativeServerResponseMethod(
      rawWriteHead,
      'writeHead',
      NATIVE_SERVER_RESPONSE_METHOD_TOKENS.writeHead
    )
      ? rawWriteHead
      : null,
    end: isUnmodifiedNativeServerResponseMethod(
      rawEnd,
      'end',
      NATIVE_SERVER_RESPONSE_METHOD_TOKENS.end
    )
      ? rawEnd
      : null,
    setHeader: isUnmodifiedNativeServerResponseMethod(
      rawSetHeader,
      'setHeader',
      NATIVE_SERVER_RESPONSE_METHOD_TOKENS.setHeader
    )
      ? rawSetHeader
      : null,
    appendHeader: isUnmodifiedNativeServerResponseMethod(
      rawAppendHeader,
      'appendHeader',
      NATIVE_SERVER_RESPONSE_METHOD_TOKENS.appendHeader
    )
      ? rawAppendHeader
      : null,
    requestStartChannel: diagnosticsChannel.channel(
      'http.server.request.start'
    ),
    responseCreatedChannel: diagnosticsChannel.channel(
      'http.server.response.created'
    ),
    responseFinishChannel: diagnosticsChannel.channel(
      'http.server.response.finish'
    ),
  }

  globalWithBaseline[NATIVE_SERVER_RESPONSE_SYMBOL] = baseline
  return baseline
}

/**
 * Returns true only when `res` still has Node's unmodified ServerResponse
 * methods, no `http.server.*` diagnostics_channel subscribers are active, and
 * no external `prefinish`, `finish`, or `close` listeners are attached beyond
 * Node's own finish listener and `expectedInternalCloseListeners` registered
 * by Next.js itself.
 */
export function isUninstrumentedServerResponse(
  res: ServerResponse,
  expectedInternalCloseListeners = 0,
  baseline: NativeServerResponseBaseline = getNativeServerResponseBaseline()
): boolean {
  return (
    baseline.writeHead !== null &&
    res.writeHead === baseline.writeHead &&
    baseline.end !== null &&
    res.end === baseline.end &&
    baseline.setHeader !== null &&
    res.setHeader === baseline.setHeader &&
    baseline.appendHeader !== null &&
    res.appendHeader === baseline.appendHeader &&
    !baseline.requestStartChannel.hasSubscribers &&
    !baseline.responseCreatedChannel.hasSubscribers &&
    !baseline.responseFinishChannel.hasSubscribers &&
    res.listenerCount('prefinish') === 0 &&
    res.listenerCount('finish') <= 1 &&
    res.listenerCount('close') <= expectedInternalCloseListeners
  )
}
