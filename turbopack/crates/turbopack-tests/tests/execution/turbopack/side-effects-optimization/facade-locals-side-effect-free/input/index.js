// A CommonJS require materializes the module namespace through its facade.
// The body must still be evaluated when the module is used, even if the
// package declares it side-effect-free.
const instrumentation = require('./instrumentation-client')

it('evaluates the body of a used module that is declared side-effect-free', () => {
  expect(globalThis.__instrumentation_client_evaluations).toBe(1)
})

it('resolves the reexported binding through the facade', () => {
  expect(instrumentation.onRouterTransitionStart).toBe(
    'onRouterTransitionStart'
  )
})
