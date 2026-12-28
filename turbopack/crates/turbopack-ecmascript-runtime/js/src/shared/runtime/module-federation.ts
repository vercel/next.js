/// <reference path="./runtime-utils.ts" />

// Every federation module in this runtime shares the same state. Other runtimes
// may define different providers for the same scope and must not share it.
contextPrototype.B = {
  shareScopes: Object.create(null),
  initScopes: Object.create(null),
  remoteInitializations: Object.create(null),
  toNamespace(value) {
    const namespace = value as
      | { __esModule?: unknown; [Symbol.toStringTag]?: unknown }
      | null
      | undefined
    if (namespace?.__esModule || namespace?.[Symbol.toStringTag] === 'Module') {
      return value
    }
    // A federated proxy awaits its factory at module scope. The async-module
    // wrapper supplies the namespace promise before esmImport can apply its
    // normal CJS conversion, so apply that same conversion to the settled value.
    return interopEsm(value, createNS(value))
  },
}
