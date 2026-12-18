// This module contains top-level code but no local exports. The package's
// sideEffects glob does not match this file.
globalThis.__instrumentation_client_evaluations =
  (globalThis.__instrumentation_client_evaluations ?? 0) + 1

export { onRouterTransitionStart } from './reexported'
