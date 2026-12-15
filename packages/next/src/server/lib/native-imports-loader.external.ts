// Externalized so every route chunk shares one addon cache and process.dlopen isn't bundled.

import { realpathSync } from 'fs'
import { isMainThread } from 'worker_threads'

export type CallResult =
  | { status: 'ok'; output: Buffer }
  | {
      status:
        | 'guest-error'
        | 'panic'
        | 'abi-mismatch'
        | 'caller-error'
        | 'unknown'
      message?: string
      stack?: string
    }

export interface NativeAddon {
  callAsync(id: number, args: Uint8Array): Promise<CallResult>
  restoreExitSignals(signals: Array<'SIGINT' | 'SIGTERM'>): void
}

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
  // Snapshot exit signals using Node's default handler before dlopen (main thread only,
  // since worker threads can't observe main-thread signal listeners).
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
