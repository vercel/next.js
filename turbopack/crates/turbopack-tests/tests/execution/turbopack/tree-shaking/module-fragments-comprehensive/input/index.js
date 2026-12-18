it('splits exports, dependencies, pure calls, displayName, classes, and shared state across async chunks', async () => {
  const modA = await import('./route-a')
  const a = modA.resultA()
  expect(a.out).toContain('A:hi:')
  expect(a.out).toContain('ALPHA_MULTI_MARKER')
  expect(a.displayName).toBe('CompA')
  expect(a.cls).toContain('A:cls:')
  expect(a.even4).toBe(true)
  expect(a.count).toBe(5)
  expect(globalThis.__mf_events).toEqual(['utils-init'])

  // Before loading route-b, heavy-b and betaTag must NOT have been loaded into __turbopack_modules__!
  const loadedBeforeB = Array.from(__turbopack_modules__.entries())
    .filter(([id]) => !id.includes('/input/index.js'))
    .map(([, f]) => f.toString())
    .join('\n')
  const markerB = ['HEAVY_DEP_B', 'ONLY_MARKER_8822'].map((s) => s).join('_')
  expect(loadedBeforeB).not.toContain(markerB)
  const betaMarker = ['BETA_MULTI', 'MARKER'].map((s) => s).join('_')
  expect(loadedBeforeB).not.toContain(betaMarker)

  // Verify scope hoisting: route-a's fragment AND heavy-a were merged right into route-a!
  expect(loadedBeforeB).toContain('HEAVY_DEP_A_ONLY_MARKER_9911')
  const routeAModules = Array.from(__turbopack_modules__.keys()).filter(
    (id) => id.includes('/input/heavy-a.js') || id.includes('fragment 1')
  )
  expect(routeAModules).toEqual([])

  // Now load route-b and verify live counter, shared identity, and single initialization!
  const modB = await import('./route-b')
  const b = modB.resultB()
  expect(b.out).toContain('B:yo:')
  expect(b.out).toContain('BETA_MULTI_MARKER')
  expect(b.displayName).toBe('CompB')
  expect(b.cls).toContain('B:cls:')
  expect(b.odd3).toBe(true)
  // Live binding across parts: route-b observes route-a's mutation!
  expect(b.count).toBe(5)
  // Shared private helper & init token keep exact object identity!
  expect(b.shared).toBe(a.shared)
  expect(b.token).toBe(a.token)
  // Initialization ran exactly once!
  expect(globalThis.__mf_events).toEqual(['utils-init'])

  // Verify route-b's factory does NOT contain heavy-a, and route-a's factory does NOT contain heavy-b!
  const routeAFactory = __turbopack_modules__
    .get(
      Array.from(__turbopack_modules__.keys()).find((id) =>
        id.includes('/input/route-a.js [test] (ecmascript)')
      )
    )
    .toString()
  const routeBFactory = __turbopack_modules__
    .get(
      Array.from(__turbopack_modules__.keys()).find((id) =>
        id.includes('/input/route-b.js [test] (ecmascript)')
      )
    )
    .toString()
  const markerA = ['HEAVY_DEP_A', 'ONLY_MARKER_9911'].map((s) => s).join('_')
  expect(routeAFactory).toContain(markerA)
  expect(routeAFactory).not.toContain(markerB)
  expect(routeBFactory).toContain(markerB)
  expect(routeBFactory).not.toContain(markerA)
})
