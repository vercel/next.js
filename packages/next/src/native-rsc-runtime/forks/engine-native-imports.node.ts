// The Node engine fork of `#engine-native-imports` (see engine-native-imports.d.ts):
// calls through the native imports addon, which ships in `next`. Engine forks are the
// only renderer modules that may use Node APIs.

import {
  load,
  callSync,
  callAsync,
  type CallResult,
  type Library,
} from 'next/dist/server/lib/native-imports-addon.external'

// The exit signals still on Node's default handler when this module loads, before
// any library does. A signal with a listener belongs to libuv, so the addon leaves
// it alone (see its `restore_exit_signals`).
const nodeDefaultSignals = (['SIGINT', 'SIGTERM'] as const).filter(
  (signal) => process.listenerCount(signal) === 0
)

// Loaded libraries, by path. (The addon also loads each library once per process.)
const libraries = new Map<string, Library>()

function loadLibrary(path: string): Library {
  let library = libraries.get(path)
  if (library === undefined) {
    library = load(path, nodeDefaultSignals)
    libraries.set(path, library)
  }
  return library
}

export function callNativeSync(
  library: string,
  id: number,
  args: Uint8Array
): Uint8Array {
  return unwrap(library, callSync(loadLibrary(library), id, args))
}

// The addon's promise resolves with any status, so failures reject here, the same way
// sync calls throw. So does a library that doesn't load.
export async function callNativeAsync(
  library: string,
  id: number,
  args: Uint8Array
): Promise<Uint8Array> {
  return unwrap(library, await callAsync(loadLibrary(library), id, args))
}

function unwrap(library: string, result: CallResult): Uint8Array {
  switch (result.status) {
    case 'ok':
      return result.output!
    // The function returned an error.
    case 'guest-error':
      throw new Error(result.message)
    // The arguments didn't fit the function's parameters, or its result didn't
    // encode. The message names the function, and the parameter if there is one.
    case 'caller-error':
      throw new TypeError(result.message)
    // The message names the function. The guest language's stack goes on `cause`,
    // since `error.stack` keeps only JS frames.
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
