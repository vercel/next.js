// The native imports addon (packages/next-native-imports), for the native RSC runtime's
// Node engine fork. Its binaries ship in `next`, in native/, for the platforms in the
// addon's `napi.targets`. Each is a literal `require`, so a trace of the page follows it.
// External, so the app's bundler leaves the requires alone.

// A loaded native library. Libraries are never unloaded.
export interface Library {
  readonly __nativeLibrary: unique symbol
}

export interface CallResult {
  status:
    | 'ok'
    | 'guest-error'
    | 'panic'
    | 'abi-mismatch'
    | 'caller-error'
    | 'unknown'
  // The encoded result, on `ok`.
  output?: Buffer
  // The error's message, on any other status.
  message?: string
  // The guest language's stack, for a panic.
  stack?: string
}

interface Addon {
  // Loads the library at `path` once per process; a later load, from any thread,
  // returns the same library. `nodeDefaultSignals` are the exit signals still on
  // Node's default handler (no JS listeners).
  load(path: string, nodeDefaultSignals: Array<'SIGINT' | 'SIGTERM'>): Library
  // Calls function `id` of `library` synchronously with the encoded arguments.
  callSync(library: Library, id: number, args: Uint8Array): CallResult
  // Calls async function `id` of `library` with the encoded arguments. The library
  // completes the call on a thread of its own; the promise resolves on Node's thread,
  // with any status.
  callAsync(library: Library, id: number, args: Uint8Array): Promise<CallResult>
}

// As in next-swc's load-failure telemetry: Node's diagnostic report names the glibc
// version, and there is none on musl.
function isMusl(): boolean {
  const report = process.report?.getReport() as
    | { header?: { glibcVersionRuntime?: string } }
    | undefined
  return !report?.header?.glibcVersionRuntime
}

function isMissingBinary(error: unknown, host: string): boolean {
  return (
    (error as NodeJS.ErrnoException | null)?.code === 'MODULE_NOT_FOUND' &&
    (error as Error).message.includes(`next-native-imports.${host}.node`)
  )
}

function loadAddon(): Addon {
  const { platform, arch } = process
  const libc = platform === 'linux' ? (isMusl() ? '-musl' : '-gnu') : ''
  const host = `${platform}-${arch}${libc}`
  try {
    /* eslint-disable @next/internal/typechecked-require -- a binary has no types; `Addon` describes it */
    switch (host) {
      case 'darwin-arm64':
        return require('../../../native/next-native-imports.darwin-arm64.node')
      case 'darwin-x64':
        return require('../../../native/next-native-imports.darwin-x64.node')
      case 'linux-arm64-gnu':
        return require('../../../native/next-native-imports.linux-arm64-gnu.node')
      case 'linux-x64-gnu':
        return require('../../../native/next-native-imports.linux-x64-gnu.node')
      default:
        break
    }
    /* eslint-enable @next/internal/typechecked-require */
  } catch (error) {
    // Preview tarballs carry only some of the binaries.
    if (isMissingBinary(error, host)) {
      throw new Error(
        `This build of \`next\` doesn't include the native imports addon for ${host}.`
      )
    }
    throw error
  }
  throw new Error(`Native imports aren't supported on ${host} yet.`)
}

export const { load, callSync, callAsync } = loadAddon()
