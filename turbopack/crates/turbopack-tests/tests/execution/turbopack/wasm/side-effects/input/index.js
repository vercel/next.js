// `side-effect-import.js` is an async module (it imports WebAssembly), so require it and await
// inside the test to keep the entrypoint synchronous.
const sideEffectImport = require('./side-effect-import.js')

it('should keep a side-effect-only import of a WebAssembly file listed in `sideEffects`', async () => {
  await sideEffectImport

  expect(globalThis.wasmStartFunctionRan).toBe(true)
})
