it('handles cascading splits, pure closure bailout, impure classes, destructured init, and non-scope-hoisted live bindings', async () => {
  const modA = await import('./route-a')
  const a = modA.runA()
  // snapAtInit MUST have captured 10 (before secret = 99), not 99!
  expect(a.a).toBe('LEAF_A_CASCADE_MARKER_111:10')
  expect(a.live).toBe(11)
  expect(a.k1).toBe('K1')
  expect(a.def).toBe('DEFAULT_OK')
  expect(globalThis.__edge_log).toEqual(['impure-class-static'])

  // Before loading route-b, leaf.js's leafB must NOT be loaded (proves cascading split!)
  const loadedBeforeB = Array.from(__turbopack_modules__.entries())
    .filter(([id]) => !id.includes('/input/index.js'))
    .map(([, f]) => f.toString())
    .join('\n')
  const leafBMarker = ['LEAF_B_CASCADE', 'MARKER_222'].map((s) => s).join('_')
  expect(loadedBeforeB).not.toContain(leafBMarker)

  const modB = await import('./route-b')
  const b = modB.runB()
  expect(b.b).toBe('LEAF_B_CASCADE_MARKER_222:impure')
  // Live binding across standalone (unmerged) parts!
  expect(b.live).toBe(11)
  expect(b.k2).toBe('K2')
  // Impure class static initializer ran exactly once!
  expect(globalThis.__edge_log).toEqual(['impure-class-static'])
})
