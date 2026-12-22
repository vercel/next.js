// A `require.resolve` of a subpath import that isn't a constant string can't be resolved at build
// time. Inside a `try` it is only reported as a warning, and the module still builds.
function load(name) {
  try {
    return require(require.resolve(`#foo/${name}`))
  } catch {
    return null
  }
}

it('should build a module with a dynamic subpath import require.resolve', () => {
  expect(typeof load).toBe('function')
})
