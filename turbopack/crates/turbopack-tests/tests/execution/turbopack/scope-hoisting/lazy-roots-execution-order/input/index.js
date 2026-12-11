it('should preserve the import order of whichever lazy root runs first', () => {
  const loadABFirst = {
    ab: () => require('./ab-first-ab.js'),
    ba: () => require('./ab-first-ba.js'),
  }
  // The query strings give this pair fresh instances of the shared modules.
  const loadBAFirst = {
    ab: () => require('./ba-first-ab.js'),
    ba: () => require('./ba-first-ba.js'),
  }

  globalThis.lazyRootsOrder = []
  loadABFirst.ab()
  expect(globalThis.lazyRootsOrder).toEqual(['a', 'b'])
  loadABFirst.ba()
  expect(globalThis.lazyRootsOrder).toEqual(['a', 'b'])

  globalThis.lazyRootsOrder = []
  loadBAFirst.ba()
  expect(globalThis.lazyRootsOrder).toEqual(['b', 'a'])
  loadBAFirst.ab()
  expect(globalThis.lazyRootsOrder).toEqual(['b', 'a'])
})
