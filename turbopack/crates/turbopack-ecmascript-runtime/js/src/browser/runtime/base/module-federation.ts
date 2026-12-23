/// <reference path="./runtime-base.ts" />
/// <reference path="../../../shared/runtime/runtime-utils.ts" />

// This source is only emitted in federation-enabled browser runtimes.
const sharedCommonJsValues = (federationCommonJsValues = new WeakMap<
  EsmNamespaceObject,
  Exports
>())

// Share providers expose the original CommonJS exports, not their import()
// wrappers. Keep real ESM namespaces as-is, including live bindings.
browserContextPrototype.J = function getFederationSharedValue(namespace) {
  return sharedCommonJsValues.has(namespace)
    ? sharedCommonJsValues.get(namespace)
    : namespace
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
