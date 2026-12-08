// Native imports: functions of a Go package compiled directly into a Node-API
// (`.node`) addon, called by function ID. The wrapper Turbopack generates for
// a `.go` import binds each function with `bind`; this module encodes
// arguments as a JSON array, coordinates with Next.js rendering (via `io()`),
// invokes the addon through `native-imports-loader.external`, and decodes the
// JSON result.

import { workUnitAsyncStorage } from '../app-render/work-unit-async-storage.external'
import { io } from '../request/io'
import { loadLibrary, type CallResult } from './native-imports-loader.external'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function encode(args: unknown[]): Uint8Array {
  return encoder.encode(JSON.stringify(args))
}

function decode(result: Uint8Array): unknown {
  return JSON.parse(decoder.decode(result))
}

function unwrap(library: string, result: CallResult): Uint8Array {
  switch (result.status) {
    case 'ok':
      return result.output!
    // The function returned an error, or its result failed JSON encoding.
    case 'guest-error':
      throw new Error(result.message)
    // The arguments didn't fit the function's parameters. The message names
    // the function, and the parameter if there is one.
    case 'caller-error':
      throw new TypeError(result.message)
    // The message names the function. The guest language's stack goes on
    // `cause`, since `error.stack` keeps only JS frames.
    case 'panic':
      throw new Error(
        result.message,
        result.stack ? { cause: new Error(result.stack) } : undefined
      )
    case 'abi-mismatch':
    case 'unknown':
      throw new Error(
        `The native library ${library} failed (${result.status}): ${result.message}`
      )
  }
}

// Function `id` of the compiled Go `.node` addon at `library` (an absolute
// path), as an async JS function. Each call runs on a goroutine and returns a
// Promise of its result, which rejects if anything fails. Under Cache
// Components, an uncached call suspends during prerendering via `io()` rather
// than running at build time; inside `"use cache"` it runs normally.
export function bind(
  library: string,
  id: number
): (...args: unknown[]) => Promise<unknown> {
  return async (...args) => {
    const workUnitStore = workUnitAsyncStorage.getStore()
    if (workUnitStore?.phase !== 'after') {
      await io()
    }
    return decode(
      unwrap(library, await loadLibrary(library).callAsync(id, encode(args)))
    )
  }
}
