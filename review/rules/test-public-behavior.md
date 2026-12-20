# Test public behavior

rule: Tests go through public behavior. A bugfix's regression test is an e2e test when the bug is user-visible; unit, model, and property tests are welcome in addition, or instead when public behavior is unchanged (such as internal memory retention). Never introduce an e2e test that forces or asserts on V8 garbage collection.

severity: escalate (strong) for integration or e2e tests (`test/{e2e,development,production}/**`) that force V8 GC or assert on garbage collection; escalate (medium) otherwise. A unit test that reaches into internals is fine when the PR says why an e2e test can't show the behavior, e.g. a pure algorithm with many edge cases, internal memory or reference retention where HTTP/HTML/RSC output is unchanged, or a crate with no JS surface.

## Signs in review

- A test that imports from `packages/next/src/**` to call a helper directly, when the behavior it checks is user-visible
- A bugfix for user-visible behavior whose only new test is a unit, model, or property test
- A test that asserts on internal state (cache map contents, router state shape, the number of requests) instead of what the user sees
- Router or prefetch tests that poll the network with `retry()` or timers instead of using `createRouterAct` (see [.agents/skills/router-act](../../.agents/skills/router-act/SKILL.md))
- A test under `test/e2e/**`, `test/development/**`, or `test/production/**` (or its fixture app) that forces V8 GC (`v8.setFlagsFromString('--expose-gc')` / `'--expose_gc'`, `vm.runInNewContext('gc')`, `global.gc()`) or asserts on `WeakRef` / `FinalizationRegistry` garbage collection

## Example

Bad: a fix to segment cache invalidation, tested by poking the internal map:

```ts
import { createCacheMap } from 'next/dist/client/components/segment-cache/cache-map'

it('evicts stale entries', () => {
  const map = createCacheMap()
  map.set(key, entry)
  invalidate(map, key)
  expect(map.get(key)).toBeUndefined()
})
```

Good: an e2e test that shows the user-visible result, using `createRouterAct` to control the network:

```ts
it('refetches the segment after revalidation', async () => {
  let page: Playwright.Page
  const browser = await next.browser('/', {
    beforePageLoad(p) {
      page = p
    },
  })
  const act = createRouterAct(page)
  await act(() => browser.elementByCss('a[href="/posts"]').click(), {
    includes: 'Post v2',
  })
})
```

A property test of the eviction logic is a good addition next to this, but it doesn't replace it.

More examples:

- Bad (strong): an e2e fixture route under `test/e2e/**` that calls `v8.setFlagsFromString('--expose_gc')` and `vm.runInNewContext('gc')` to assert a `WeakRef` to a streamed `ArrayBuffer` was collected (#103642). Garbage collection is a V8 internal, not public behavior: forcing it through a full Next.js app requires single-process mode, couples to Node/V8 and React serialization heuristics (skipping unsupported Node versions), and silently passes vacuously if an upstream layer copies the tracked object.
- Good (for internal memory retention): verify buffer disposal or reference clearing directly in an isolated unit test (preferring deterministic disposal assertions over forced GC when possible), and state in the PR description why public HTTP/HTML/RSC output is unchanged. Pair it with normal e2e tests only for user-visible behavior the change touches.

## Why

E2E tests check what users actually depend on, and they survive refactors: the internals can be rewritten without touching the test. Tests that reach into internals break on every refactor and can pass while the user-visible behavior is broken. E2E tests that assert on V8 garbage collection fail in the same way: they depend on V8 GC scheduling, Node version, single-process execution, and framework or React object-copying heuristics, so they flake across runtimes or go silently green while a leak still exists.

TODO: an Oxlint rule banning `v8.setFlagsFromString`, `--expose-gc`/`--expose_gc`, and `WeakRef`/`FinalizationRegistry` in `test/{e2e,development,production}/**` would enforce the mechanical part of the GC check automatically.
