# `@next/native-imports`

The Node addon behind native imports on the native RSC runtime (experimental): a page on the runtime imports a Go package, the build compiles it into a C shared library, and this addon loads the library and calls its functions. The runtime's Node engine fork calls it through `next/dist/server/lib/native-imports-addon.external.js`.

This package only builds the addon; it isn't published. The binaries ship inside `next`, in `packages/next/native/` (ignored by git), and `next`'s `server/lib/native-imports-addon.external.ts` loads the one for the host. The platforms are this package's `napi.targets`.

It's small on purpose, apart from `@next/swc`: `next start` and a deployed function load it, and they don't load `@next/swc`.

## Crates

- `crates/next-native-imports`: engine-neutral. Loads a library once per process (cached by path, never unloaded), calls `next_init` with a static host vtable, makes sync and async calls, and maps their statuses. An async call completes through the vtable's `complete`, from one of the library's threads, and the completion is looked up by call ID in a process-wide table.
- `crates/next-native-imports-napi`: the Node binding (napi), built into `packages/next/native/next-native-imports.<platform>.node`. An async call returns a Promise, settled on Node's thread through a napi deferred. It also restores the default exit-signal behavior that loading Go breaks on macOS.

## Development

```sh
pnpm build-native   # or `pnpm build-all` at the repo root
```

This builds the addon for the host into `packages/next/native/`.
