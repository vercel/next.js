// Process-wide loader for compiled Go Node-API (`.node`) addons. Externalized
// by `NextExternalResolvePlugin` so every route chunk in a Node.js process
// shares one singleton cache and `process.dlopen` is left untouched by the
// app bundler.

import { realpathSync } from 'fs'
import { isMainThread } from 'worker_threads'

export interface CallResult {
  status:
    | 'ok'
    | 'guest-error'
    | 'panic'
    | 'abi-mismatch'
    | 'caller-error'
    | 'unknown'
  // The encoded JSON result, on `ok`.
  output?: Buffer
  // The error's message, on any other status.
  message?: string
  // The guest language's stack, for a panic.
  stack?: string
}

export interface NativeAddon {
  callAsync(id: number, args: Uint8Array): Promise<CallResult>
  restoreExitSignals(signals: Array<'SIGINT' | 'SIGTERM'>): void
}

// Each compiled Go `.node` addon embeds its own Go runtime, and loading two
// Go runtimes in one Node.js process is unsupported (for example, visiting two
// routes in `next dev` that import different Go packages, or after editing a
// Go package without restarting `next dev`).
let loadedAddonPath: string | undefined
let loadedAddon: NativeAddon | undefined

function canonicalizePath(libraryPath: string): string {
  try {
    return realpathSync(libraryPath)
  } catch {
    return libraryPath
  }
}

export function loadLibrary(libraryPath: string): NativeAddon {
  const key = canonicalizePath(libraryPath)
  if (loadedAddon !== undefined) {
    if (loadedAddonPath === key) {
      return loadedAddon
    }
    throw new Error(
      `Only one Go package can be loaded per Node.js process. ` +
        `Already loaded ${loadedAddonPath}, cannot also load ${key}. ` +
        `If you edited a Go package during \`next dev\`, restart the dev server.`
    )
  }
  // Snapshot exit signals still on Node's default handler immediately before
  // dlopen, and only on the main thread (worker threads cannot observe the
  // main thread's signal listeners).
  const nodeDefaultSignals = isMainThread
    ? (['SIGINT', 'SIGTERM'] as const).filter(
        (signal) => process.listenerCount(signal) === 0
      )
    : []
  const mod = { exports: {} as NativeAddon }
  process.dlopen(mod, key)
  const addon = mod.exports
  if (nodeDefaultSignals.length > 0) {
    addon.restoreExitSignals(nodeDefaultSignals)
  }
  loadedAddonPath = key
  loadedAddon = addon
  return addon
}
