// `a` and `b` load each other, `c`, `d` and `e` load each other, and `f` loads itself. Each is
// entered through more than one async parent.
it('should load an import() cycle of two through either parent', async () => {
  const { viaB } = await import('./q.js')
  const b = await viaB()
  const a = await b.loadA()
  expect(a.name).toBe('a')
  const { viaA } = await import('./p.js')
  expect(await viaA()).toBe(a)
  expect(await a.loadB()).toBe(b)
  expect((await a.loadB()).name).toBe('b')
})

it('should load an import() cycle of three through every parent', async () => {
  const { viaE } = await import('./t.js')
  const e = await viaE()
  const c = await e.loadC()
  const d = await e.loadD()
  expect([c.name, d.name, e.name]).toEqual(['c', 'd', 'e'])
  expect(await c.loadD()).toBe(d)
  expect(await d.loadE()).toBe(e)
  const { viaC } = await import('./r.js')
  expect(await viaC()).toBe(c)
  const { viaD } = await import('./s.js')
  expect(await viaD()).toBe(d)
  expect(globalThis.cycleEvaluations).toEqual({ c: 1, d: 1, e: 1 })
})

it('should load a module that imports itself', async () => {
  const { viaF } = await import('./p.js')
  expect(await viaF(3)).toBe('f done')
  const { viaF: viaF2 } = await import('./q.js')
  expect(await viaF2(2)).toBe('f done')
})
