it('should load an async target shared by async parents that loaded different modules', async () => {
  globalThis.sharedEvaluations = 0
  const viaB = await import('./b.js')
  const tViaB = await viaB.loadTarget()
  const viaA = await import('./a.js')
  const tViaA = await viaA.loadTarget()
  expect(tViaA.shared).toBe(viaA.shared)
  expect(tViaB.shared).toBe(viaA.shared)
  expect(tViaA.own).toBe('target')
  expect(globalThis.sharedEvaluations).toBe(1)
})
