// `a` and `b` load each other, `c`, `d` and `e` load each other, and `f` loads itself. Each is
// entered through more than one async parent. `g` and `h` load each other and a shared `target`,
// and are both loaded from the entry. The test options name chunks by content hashes, so the
// paths an async loader embeds depend on the content of the chunks it loads.
it('should load an import() cycle of two through either parent', async () => {
  const { viaB } = await import('./q.js')
  const b = await viaB()
  const a = await b.loadA()
  expect(a.name).toBe('a')
  const { viaA } = await import('./p.js')
  expect(await viaA()).toBe(a)
  expect(await a.loadB()).toBe(b)
  expect((await a.loadB()).name).toBe('b')
  expect(globalThis.pairEvaluations).toEqual({ a: 1, b: 1 })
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
  const p = await import('./p.js')
  expect(await p.viaF(3)).toBe('f done')
  const q = await import('./q.js')
  expect(await q.viaF(2)).toBe('f done')
  const fViaP = await p.loadF()
  expect(await q.loadF()).toBe(fViaP)
  expect(await fViaP.loadSelf()).toBe(fViaP)
  expect(globalThis.selfEvaluations).toBe(1)
})

it('should load an async target shared by an import() cycle', async () => {
  const [g, h] = await Promise.all([import('./g.js'), import('./h.js')])
  expect(await g.loadH()).toBe(h)
  expect(await h.loadG()).toBe(g)
  const targetViaG = await g.loadTarget()
  expect(await h.loadTarget()).toBe(targetViaG)
  expect(targetViaG.name).toBe('target')
  expect(targetViaG.shared).toBe(g.shared)
  expect(globalThis.sharedEvaluations).toBe(1)
})
