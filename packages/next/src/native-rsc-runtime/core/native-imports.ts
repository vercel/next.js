// Native imports: functions of a native library (a Go package compiled into a C shared
// library) called by function ID. The wrapper Turbopack generates for the import binds
// each function with `bind`; this module encodes the arguments as a JSON array, makes the
// call, and decodes the JSON result.

import { callNativeSync, callNativeAsync } from '#engine-native-imports'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function encode(args: unknown[]): Uint8Array {
  return encoder.encode(JSON.stringify(args))
}

function decode(result: Uint8Array): unknown {
  return JSON.parse(decoder.decode(result))
}

// Function `id` of the library at `library` (an absolute path), as a JS function. A sync
// function returns its result, and a function that fails throws. An async function runs
// off the JS thread and returns a Promise of its result, which rejects if anything fails,
// before the call starts or in the function.
export function bind(
  library: string,
  id: number,
  isAsync: boolean
): (...args: unknown[]) => unknown {
  if (isAsync) {
    return async (...args) =>
      decode(await callNativeAsync(library, id, encode(args)))
  }
  return (...args) => decode(callNativeSync(library, id, encode(args)))
}
