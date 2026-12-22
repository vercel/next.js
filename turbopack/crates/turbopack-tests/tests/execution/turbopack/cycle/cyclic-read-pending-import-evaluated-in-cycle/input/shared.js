// The side effect is needed: without it, the bare import of this module is removed, and the module
// is only evaluated by the import in `a.js`.
globalThis.sharedEvaluated = true

// Not a constant that can be inlined into the importer.
export const shared = ['shared'].join('')
