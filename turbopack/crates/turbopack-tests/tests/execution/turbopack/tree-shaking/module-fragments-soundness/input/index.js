import { runScc } from './scc-a'

it('preserves JS semantics for all module-fragments soundness edge cases', async () => {
  const modA = await import('./route-a')
  const a = await modA.runA()

  // Verify splitting actually occurred before loading route-b or route-all!
  const loadedKeysBeforeB = Array.from(__turbopack_modules__.keys())
  expect(
    loadedKeysBeforeB.some(
      (id) => id.includes('/input/lib.js') && id.includes('fragment ')
    )
  ).toBe(true)
  expect(
    loadedKeysBeforeB.some(
      (id) => id.includes('/input/ns-lib.js') && id.includes('fragment ')
    )
  ).toBe(true)
  // Verify `/* turbopack: no-split */` and `"use turbopack: no split"` opt out of splitting!
  expect(
    loadedKeysBeforeB.some(
      (id) =>
        id.includes('/input/no-split-comment-lib.js') &&
        id.includes('fragment ')
    )
  ).toBe(false)
  expect(
    loadedKeysBeforeB.some(
      (id) =>
        id.includes('/input/no-split-directive-lib.js') &&
        id.includes('fragment ')
    )
  ).toBe(false)
  expect(
    loadedKeysBeforeB.some((id) =>
      id.includes('/input/no-split-comment-lib.js')
    )
  ).toBe(true)
  expect(
    loadedKeysBeforeB.some((id) =>
      id.includes('/input/no-split-directive-lib.js')
    )
  ).toBe(true)
  const loadedBeforeB = Array.from(__turbopack_modules__.entries())
    .filter(([id]) => !id.includes('/input/index.js'))
    .map(([, f]) => f.toString())
    .join('\n')
  const pureBMarker = ['PURE', 'B', 'MARKER'].join('_')
  const nsFeatBMarker = ['NS', 'FEAT', 'B', 'MARKER'].join('_')
  expect(loadedBeforeB).not.toContain(pureBMarker)
  expect(loadedBeforeB).not.toContain(nsFeatBMarker)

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

  // 9. Cross-module eager live-binding snapshot captured 'initial' before route-a mutated it
  expect(a.extOnlyA).toBe('EXT_A')
  expect(b.snapExt).toBe('initial')

  // 10. Forward non-hoisted dependency in /*#__PURE__*/ stayed undefined (not 42)
  expect(a.laterB).toBe(42)
  expect(b.pureForwardB).toBeUndefined()

  // 11. /*#__PURE__*/ new ProtoClass() ran before later init patched ProtoClass.prototype.tag
  expect(a.protoTagAfterInit).toBe('patched')
  expect(b.protoInstTagAtCtor).toBeUndefined()

  // 12. Transitive attached write through closure arg to /*#__PURE__*/ call saw 1, not 2
  expect(a.objK).toBe(2)
  expect(b.snapClosure).toBe(1)

  // 13. import.meta maintains single mutable object identity across all exports
  expect(a.metaA).toBe(b.metaB)

  // 14. Escaping namespace route works alongside split narrow routes
  expect(a.featA).toBe('NS_FEAT_A_MARKER')
  expect(b.featB).toBe('NS_FEAT_B_MARKER')
  const modAll = await import('./route-all')
  expect(modAll.runAll()).toEqual(['NS_FEAT_A_MARKER', 'NS_FEAT_B_MARKER'])

  // 15. Multi-node SCC containing Async edge preserves downstream split export
  expect(a.targetOnlyA).toBe('SCC_ONLY_A')
  expect(b.targetOnlyB).toBe('SCC_ONLY_B')
  expect(await runScc()).toBe('PING:SCC_TARGET_OK')

  // 16. `/* turbopack: no-split */` and `"use turbopack: no split"` modules still execute intact
  expect(a.noSplitCommentA).toBe('NO_SPLIT_COMMENT_A')
  expect(b.noSplitCommentB).toBe('NO_SPLIT_COMMENT_B')
  expect(a.noSplitDirectiveA).toBe('NO_SPLIT_DIRECTIVE_A')
  expect(b.noSplitDirectiveB).toBe('NO_SPLIT_DIRECTIVE_B')
})
