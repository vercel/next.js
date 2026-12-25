// This file should be imported before any others. It sets up the environment
// for later imports to work properly.

// expose AsyncLocalStorage on global for react usage if it isn't already provided by the environment
const NODE_ASYNC_HOOKS_SYMBOL = Symbol.for('@next/node-async-hooks')
const NATIVE_WRITE_HEAD_SYMBOL = Symbol.for('@next/native-write-head')
const asyncHooks = require('async_hooks') as typeof import('async_hooks')
const nodeHttp = require('node:http') as typeof import('node:http')
const globalWithAsyncHooks = globalThis as typeof globalThis & {
  AsyncLocalStorage?: typeof asyncHooks.AsyncLocalStorage
  [NODE_ASYNC_HOOKS_SYMBOL]?: {
    AsyncLocalStorage: typeof asyncHooks.AsyncLocalStorage
    AsyncResource: typeof asyncHooks.AsyncResource
  }
  [NATIVE_WRITE_HEAD_SYMBOL]?: typeof nodeHttp.ServerResponse.prototype.writeHead
}

if (typeof globalWithAsyncHooks.AsyncLocalStorage !== 'function') {
  globalWithAsyncHooks.AsyncLocalStorage = asyncHooks.AsyncLocalStorage
}

globalWithAsyncHooks[NODE_ASYNC_HOOKS_SYMBOL] = {
  AsyncLocalStorage: asyncHooks.AsyncLocalStorage,
  AsyncResource: asyncHooks.AsyncResource,
}

// Capture Node's unmodified ServerResponse.prototype.writeHead before
// instrumentation hooks or user code can patch the prototype.
if (globalWithAsyncHooks[NATIVE_WRITE_HEAD_SYMBOL] === undefined) {
  globalWithAsyncHooks[NATIVE_WRITE_HEAD_SYMBOL] =
    nodeHttp.ServerResponse.prototype.writeHead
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
