// Calls of named imports from CommonJS modules. A call of an export that provably never reads
// `this` is emitted as a method call on the namespace, without the `(0, …)` wrapper. Everything
// else keeps the wrapper, so that the namespace never leaks into the call as `this`.
//
// The functions below are the generated code, so their source shows how each call was emitted.
import { add, double, increment, triple, viaModule, tag } from './free.js'
import {
  usesThis,
  twice,
  reassigned,
  reassignedLater,
  toString,
  letLocal,
  inExpression,
} from './uses-this.js'
import * as usesThisNamespace from './uses-this.js'
import { fromLiteral, method, arrow } from './object-literal.js'
import { methodUsesThis } from './object-literal-uses-this.js'
import { compound } from './compound-write.js'
import { inherited } from './prototype-write.js'
import { superReceiver } from './super-method.js'
import { forwarded } from './forward.js'
import { unknownForward } from './forward-unknown.js'
import { shadowed } from './forward-shadowed.js'
import { forwardedAndWritten, extra } from './forward-and-write.js'
import defaultExport from './default-export.js'
import { callCycleExport } from './cycle-importer.js'
import { cycleExport } from './cycle-cjs.js'

function wrapperCount(fn) {
  return fn.toString().match(/\(0,\s*/g)?.length ?? 0
}

function expectUnwrapped(fn) {
  expect(wrapperCount(fn)).toBe(0)
}

// Expects each of the `calls` calls in `fn` to keep the wrapper.
function expectWrapped(fn, calls = 1) {
  expect(wrapperCount(fn)).toBe(calls)
}

describe('this-free CommonJS exports', () => {
  it('calls function expressions, arrows and local functions', () => {
    const calls = () => [add(1, 2), double(2), increment(1), triple(2)]
    expect(calls()).toEqual([3, 4, 2, 6])
    expectUnwrapped(calls)
  })

  it('calls an export written through module.exports', () => {
    const call = () => viaModule()
    expect(call()).toBe('via-module')
    expectUnwrapped(call)
  })

  it('calls exports optionally and as template tags', () => {
    const optional = () => add?.(2, 3)
    const tagged = () => tag`tagged`
    expect(optional()).toBe(5)
    expect(tagged()).toBe('tagged')
    expectUnwrapped(optional)
    expectUnwrapped(tagged)
  })

  it('calls exports of a module.exports object literal', () => {
    const calls = () => [fromLiteral(), method(), arrow()]
    expect(calls()).toEqual(['from-literal', 'method', 'arrow'])
    expectUnwrapped(calls)
  })

  it('calls an export forwarded through a compile-time branch', () => {
    const call = () => forwarded()
    expect(call()).toBe('forwarded')
    expectUnwrapped(call)
  })
})

describe('CommonJS exports that may read `this`', () => {
  it('keeps calling an export that reads `this` without a receiver', () => {
    const call = () => usesThis()
    expect(call()).toBe('no-this')
    expectWrapped(call)
  })

  it('keeps the receiver of a namespace member call', () => {
    expect(usesThisNamespace.usesThis()).toBe('has-this')
  })

  it('keeps the wrapper for a name written twice', () => {
    const call = () => twice()
    expect(call()).toBe('no-this')
    expectWrapped(call)
  })

  it('keeps the wrapper for a reassigned local', () => {
    const call = () => reassigned()
    expect(call()).toBe('original')
    expect(reassignedLater()).toBe('no-this')
    expectWrapped(call)
  })

  it('keeps the current output for an Object.prototype name', () => {
    const call = () => toString()
    expect(call()).toBe('custom-to-string')
    expectWrapped(call)
  })

  it('keeps the wrapper for a `let` local and a write inside an expression', () => {
    const calls = () => [letLocal(), inExpression()]
    expect(calls()).toEqual(['let-local', 'in-expression'])
    expectWrapped(calls, 2)
  })

  it('keeps the wrapper for an object literal property that may read `this`', () => {
    const call = () => methodUsesThis()
    expect(call()).toBe('no-this')
    expectWrapped(call)
  })

  it('keeps the wrapper for an export replaced by a compound assignment', () => {
    const call = () => compound()
    expect(call()).toBe('no-this')
    expectWrapped(call)
  })

  it('keeps the wrapper when the exports object may have another prototype', () => {
    const call = () => inherited()
    expect(call()).toBe('no-this')
    expectWrapped(call)
  })

  it('keeps the wrapper for a method that uses its receiver through `super`', () => {
    const call = () => superReceiver()
    expect(call()).toBe('[object Undefined]')
    expectWrapped(call)
  })

  it('keeps the current output for a default import', () => {
    expect(defaultExport()).toBe('no-this')
  })
})

describe('forwarding that cannot be proven', () => {
  it('keeps the wrapper when the branch is not known', () => {
    const call = () => unknownForward()
    expect(call()).toBe('b')
    expectWrapped(call)
  })

  it('keeps the wrapper when `require` is shadowed', () => {
    const call = () => shadowed()
    expect(call()).toBe('no-this')
    expectWrapped(call)
  })

  it('keeps the wrapper when the module also writes exports', () => {
    const calls = () => [forwardedAndWritten(), extra()]
    expect(calls()).toEqual(['forwarded-and-written', 'no-this'])
    expectWrapped(calls, 2)
  })
})

describe('evaluation cycles', () => {
  it('keeps the wrapper for an export that can be observed early', () => {
    const call = () => cycleExport()
    expect(call()).toBe('cycle')
    expect(callCycleExport()).toBe('cycle')
    expectWrapped(call)
    expectWrapped(callCycleExport)
  })
})
