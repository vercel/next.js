// This file should be imported before any others. It sets up the environment
// for later imports to work properly.

// expose AsyncLocalStorage on global for react usage if it isn't already provided by the environment
import {
  getNativeServerResponseBaseline,
  isUninstrumentedServerResponse,
} from './native-server-response'

const NODE_ASYNC_HOOKS_SYMBOL = Symbol.for('@next/node-async-hooks')
const asyncHooks = require('async_hooks') as typeof import('async_hooks')

const globalWithAsyncHooks = globalThis as typeof globalThis & {
  AsyncLocalStorage?: typeof asyncHooks.AsyncLocalStorage
  [NODE_ASYNC_HOOKS_SYMBOL]?: {
    AsyncLocalStorage: typeof asyncHooks.AsyncLocalStorage
    AsyncResource: typeof asyncHooks.AsyncResource
  }
}

if (typeof globalWithAsyncHooks.AsyncLocalStorage !== 'function') {
  globalWithAsyncHooks.AsyncLocalStorage = asyncHooks.AsyncLocalStorage
}

globalWithAsyncHooks[NODE_ASYNC_HOOKS_SYMBOL] = {
  AsyncLocalStorage: asyncHooks.AsyncLocalStorage,
  AsyncResource: asyncHooks.AsyncResource,
}

// Eagerly verify and capture Node's unmodified ServerResponse methods at boot
// before instrumentation hooks or user code can patch the prototype.
const nativeServerResponseBaseline = getNativeServerResponseBaseline()

export function canDeferServerResponseHeaders(
  res: import('node:http').ServerResponse
): boolean {
  return isUninstrumentedServerResponse(res, 0, nativeServerResponseBaseline)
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
