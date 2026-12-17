const mathAsyncModule = require('./math.js')

it('should load wasm modules when module fragments are enabled', async () => {
  // math.js is an async module, so we require it and await inside this function to make sure the entrypoint isn't async.
  const { add, compiled } = await mathAsyncModule

  expect(add(22, 2200)).toEqual(22 + 2200)
  expect(compiled).toBeInstanceOf(WebAssembly.Module)
})
