# Test public behavior

rule: Tests go through public behavior. A bugfix for user-visible behavior gets an e2e regression test. Unit, model, and property tests are welcome in addition, or instead when user-visible behavior doesn't change (such as internal memory retention). Don't write e2e tests that force or assert on garbage collection.

severity: escalate (strong) for e2e tests (`test/{e2e,development,production}/**`) that force or assert on garbage collection. Escalate (medium) otherwise. A unit test that reaches into internals is fine when the PR says why an e2e test can't show the behavior, e.g. a pure algorithm with many edge cases, internal memory retention where user-visible output is unchanged, or a crate with no JS surface.

## Signs in review

- A test that imports from `packages/next/src/**` to call a helper directly, when the behavior it checks is user-visible
- A bugfix for user-visible behavior whose only new test is a unit, model, or property test
- A test that asserts on internal state (cache map contents, router state shape, the number of requests) instead of what the user sees
- Router or prefetch tests that poll the network with `retry()` or timers instead of using `createRouterAct` (see [.agents/skills/router-act](../../.agents/skills/router-act/SKILL.md))
- A test or fixture under `test/{e2e,development,production}/**` that forces garbage collection (`--expose-gc`, `--expose_gc`, `v8.setFlagsFromString`, `vm.runInNewContext('gc')`, `global.gc()`) or asserts on `WeakRef` or `FinalizationRegistry` collection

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

- Bad (strong): an e2e test or fixture that enables `--expose-gc` (or calls `v8.setFlagsFromString`) and invokes `gc()` to assert a `WeakRef` was collected. Garbage collection is a runtime internal, not public behavior.
- Good: for an internal memory-retention fix with no user-visible change, test reference clearing or resource cleanup directly in a unit test and explain in the PR description why an e2e test can't show it. Add e2e tests only for user-visible behavior the change affects.

## Why

E2E tests check what users actually depend on, and they survive refactors: the internals can be rewritten without touching the test. Tests that reach into internals break on every refactor and can pass while the user-visible behavior is broken. E2E tests that force or assert on garbage collection fail the same way: they depend on GC scheduling, Node version, single-process execution, and internal allocation or copying behavior, so they flake across environments or pass without catching a real leak.

TODO: add a lint rule disallowing forced GC (`v8.setFlagsFromString`, `--expose-gc`, `global.gc`) in `test/{e2e,development,production}/**`.
