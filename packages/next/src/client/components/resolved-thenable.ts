/**
 * A "Thenable" that is already fulfilled, so passing it to `use()` returns
 * synchronously. This is used to keep calling `use()` in renders that have
 * nothing to wait for.
 */
export const resolvedThenable = {
  then: () => {},
  status: 'fulfilled',
  value: undefined,
  // An empty list stops React from reporting this as something the component
  // was waiting for in the Suspense DevTools.
  _debugInfo: [],
} as unknown as PromiseLike<void>
