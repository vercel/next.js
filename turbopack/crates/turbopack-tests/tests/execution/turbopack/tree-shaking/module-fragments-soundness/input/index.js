it('preserves JS semantics for all module-fragments soundness edge cases', async () => {
  const modA = await import('./route-a')
  const a = await modA.runA()

  // 1. Mutated local snapshots captured value BEFORE init mutation (1, not 2)
  expect(a.snapDirect).toBe(1)
  expect(a.snapPureArg).toBe(1)

  // 2. typeof on late global captured 'undefined' before init assigned 42 / 123
  expect(a.typeofBeforeInit).toBe('undefined')
  expect(globalThis.__mf_sound_late_global).toBe(42)
  expect(a.pureTypeofSnap).toBe('undefined')
  expect(globalThis.__mf_sound_late_global_2).toBe(123)
  expect(a.snapMutObj).toBe(1)
  expect(a.snapMutArr).toEqual([1, 2, 3])
  expect(a.snapClosedObj).toBe(1)
  expect(a.snapAliasObj).toBe(10)
  expect(a.selfMutTag).toBe('replaced')
  expect(a.pluginLoadedBeforeB).toBe(0)
  expect(a.strExports).toEqual(['STR_AB', 'STR_C'])

  // 3. Parenthesized assignment target updated shared live binding
  expect(a.parenAfterBump).toBe(30)

  // 4. Static class setter side effects ran during init (both exported & local class decl)
  expect(globalThis.__sound_log).toEqual([
    'static-setter:ok',
    'local-static-setter:local-ok',
    'block:99',
  ])

  // 5. Live cross-part calls via fn?.(), fn`...`, (fn)() have `this === undefined`
  expect(a.liveBefore).toEqual([
    { thisType: 'undefined', arg: 'opt' },
    { thisType: 'undefined', arg: 'tpl' },
    { thisType: 'undefined', arg: 'paren' },
  ])

  // 6. Split multi-declarator dynamic import works
  expect(a.dyn).toBe('DYN_A')

  // 7. Hoisted var from if-block works without ReferenceError on block-scoped fn / getter var
  expect(a.hoisted).toBe('HOISTED_OK:A')
  expect(a.pure).toBe('PURE_A_MARKER')

  // 8. __webpack_exports_info__ bailout preserves accurate used info across all exports
  expect(a.info).toEqual({ aUsed: true, bUsed: true })

  const modB = await import('./route-b')
  const b = await modB.runB()
  expect(b.parenRead).toBe(30)
  expect(b.selfMutTag).toBe('replaced')
  expect(b.pluginLoadedAfterB).toBe(1)
  expect(b.strExports).toEqual(['STR_A', 'STR_BC'])
  expect(b.liveAfter).toEqual([
    { thisType: 'undefined', arg: 'swapped:opt' },
    { thisType: 'undefined', arg: 'swapped:tpl' },
    { thisType: 'undefined', arg: 'swapped:paren' },
  ])
  expect(b.dyn).toBe('DYN_B')
  expect(b.hoisted).toBe('HOISTED_OK:B')
  expect(b.pure).toBe('PURE_B_MARKER')
  expect(b.info).toEqual({ aUsed: true, bUsed: true })
})
