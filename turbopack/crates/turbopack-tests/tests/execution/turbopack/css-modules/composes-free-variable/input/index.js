// `__turbopack_composes__` is only special in the modules generated for CSS modules. Elsewhere
// it is an ordinary free variable.
it('leaves __turbopack_composes__ in user code alone', () => {
  expect(typeof __turbopack_composes__).toBe('undefined')
  globalThis.__turbopack_composes__ = (name) => `user:${name}`
  try {
    expect(__turbopack_composes__('base')).toBe('user:base')
  } finally {
    delete globalThis.__turbopack_composes__
  }
})
