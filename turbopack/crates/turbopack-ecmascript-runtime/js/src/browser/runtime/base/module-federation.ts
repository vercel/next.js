/// <reference path="./runtime-base.ts" />
/// <reference path="../../../shared/runtime/runtime-utils.ts" />
/// <reference path="../../../shared/runtime/async-module.ts" />

// Only provider factories call this. A CommonJS value may itself be a promise
// or thenable; only the runtime's async-module marker identifies an evaluated
// ESM namespace that must be read through the static import.
browserContextPrototype.J = function getFederationSharedValue(raw, namespace) {
  return raw !== null &&
    typeof raw === 'object' &&
    typeof isAsyncModuleExt === 'function' &&
    isAsyncModuleExt(raw)
    ? namespace
    : raw
}

// This source is only emitted in federation-enabled browser runtimes. Preserve
// ordinary chunk instrumentation and promise identity when loading by URL.
browserContextPrototype.L = function loadChunkOrExternalScript(
  this: TurbopackBrowserBaseContext<Module>,
  chunkEntry: ChunkUrlOrMerged,
  resolveOnLoad = false
) {
  if (!resolveOnLoad) return loadChunkByUrl.call(this, chunkEntry)
  if (typeof chunkEntry !== 'string') {
    return Promise.reject(
      new Error('External scripts cannot use merged chunk metadata')
    )
  }
  return BACKEND.loadChunkCached(
    SourceType.Parent,
    chunkEntry as ChunkUrl,
    true
  )
}

// A federated proxy awaits its factory at module scope. The async-module
// wrapper supplies the namespace promise before esmImport can apply its
// ordinary CJS conversion, so apply the same conversion to the settled value.
browserContextPrototype.B = function federationNamespace(value) {
  const namespace = value as
    | { __esModule?: unknown; [Symbol.toStringTag]?: unknown }
    | null
    | undefined
  if (namespace?.__esModule || namespace?.[Symbol.toStringTag] === 'Module') {
    return value
  }
  return interopEsm(value, createNS(value))
}
