it('evaluates the module a free variable is replaced with', () => {
  // The execution test harness replaces this with an import of `./free-variable.js`.
  expect(TURBOPACK_TEST_FREE_VARIABLE).toBe('free variable')
})
