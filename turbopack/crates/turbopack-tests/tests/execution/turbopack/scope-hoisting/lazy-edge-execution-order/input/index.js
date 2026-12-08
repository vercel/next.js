import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

// Traversing the require in lazy.js first reaches group.js and its imports in
// the opposite order. Eager evaluation must reach first.js before group.js.
import { lazy, loadLazyOnly } from './lazy.js'
import './first.js'
import { value } from './group.js'

it('should use eager import order without giving up scope hoisting through lazy requires', () => {
  expect(globalThis.lazyEdgeExecutionOrder).toEqual(['first', 'second'])
  expect(lazy().value).toBe(value)

  expect(globalThis.lazyOnlyEvaluations).toBeUndefined()
  expect(loadLazyOnly().read()).toEqual({ source: 'lazy-only-child' })
  expect(globalThis.lazyOnlyEvaluations).toBe(1)

  // Runtime behavior alone also passes if the merge traversal drops the edge
  // and emits the two modules separately. Check that it actually merged them.
  const output = join(process.cwd(), 'output')
  const chunks = readdirSync(output, { recursive: true })
    .filter((name) => name.endsWith('.js'))
    .map((name) => readFileSync(join(output, name), 'utf8'))
  const mergedChild = /^\/\/ MERGED MODULE: .*\/input\/lazy-only-child\.js /m
  expect(chunks.some((chunk) => mergedChild.test(chunk))).toBe(true)
})
