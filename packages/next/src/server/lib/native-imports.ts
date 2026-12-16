import { workUnitAsyncStorage } from '../app-render/work-unit-async-storage.external'
import { io } from '../request/io'
import { loadLibrary, type CallResult } from './native-imports-loader.external'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function unwrap(library: string, result: CallResult): Uint8Array {
  switch (result.status) {
    case 'ok':
      return result.output
    case 'guest-error':
      throw new Error(result.message)
    case 'caller-error':
      throw new TypeError(result.message)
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

export function bind(
  library: string,
  id: number
): (...args: unknown[]) => Promise<unknown> {
  return async (...args) => {
    const workUnitStore = workUnitAsyncStorage.getStore()
    if (workUnitStore?.phase !== 'after') {
      await io()
    }
    const result = await loadLibrary(library).callAsync(
      id,
      encoder.encode(JSON.stringify(args))
    )
    return JSON.parse(decoder.decode(unwrap(library, result)))
  }
}
