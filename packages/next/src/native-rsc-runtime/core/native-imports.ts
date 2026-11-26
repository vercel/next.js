// Native imports: functions of a native library (a Go package compiled into a C shared
// library) called by function ID. The wrapper Turbopack generates for the import binds
// each function with `bind`.

// Function `id` of the library at `library` (an absolute path), as a JS function, which
// throws for now: calling native libraries isn't implemented yet.
export function bind(
  _library: string,
  _id: number,
  _isAsync: boolean
): (...args: unknown[]) => unknown {
  return () => {
    throw new Error("Calling Go functions isn't implemented yet.")
  }
}
