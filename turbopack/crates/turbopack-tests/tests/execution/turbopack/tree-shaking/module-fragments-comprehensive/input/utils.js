import { runA } from './heavy-a'
import { runB } from './heavy-b'
import * as React from './fake-react'

// Initialization side effects (must run once in order before any export is used)
globalThis.__mf_events = globalThis.__mf_events || []
globalThis.__mf_events.push('utils-init')
const initToken = { id: 'shared-init-token' }

// Shared private helper + mutual recursion
function sharedEven(n) {
  return n === 0 ? true : sharedOdd(n - 1)
}
function sharedOdd(n) {
  return n === 0 ? false : sharedEven(n - 1)
}
const sharedIdentity = { kind: 'shared-helper' }

// Mutable state: writers stay together, live reader observes updates, unrelated exports still split
let counter = 0
export function incCounter(delta) {
  counter += delta
  return counter
}
export function readCounter() {
  return counter
}

// Multi-declarator const splitting
const alphaTag = 'ALPHA_MULTI_MARKER',
  betaTag = 'BETA_MULTI_MARKER'

// Pure React-style component + attached displayName
export const CompA = /*#__PURE__*/ React.forwardRef(function CompAImpl(v) {
  return runA(v) + '|' + alphaTag
})
CompA.displayName = 'CompA'

export const CompB = /*#__PURE__*/ React.forwardRef(function CompBImpl(v) {
  return runB(v) + '|' + betaTag
})
CompB.displayName = 'CompB'

// Pure classes
export class ClassA {
  label() {
    return runA('cls')
  }
}
export class ClassB {
  label() {
    return runB('cls')
  }
}

// Functions sharing private helpers & init token
export function featureA() {
  return {
    out: CompA.render('hi'),
    displayName: CompA.displayName,
    cls: new ClassA().label(),
    even4: sharedEven(4),
    shared: sharedIdentity,
    token: initToken,
  }
}

export function featureB() {
  return {
    out: CompB.render('yo'),
    displayName: CompB.displayName,
    cls: new ClassB().label(),
    odd3: sharedOdd(3),
    shared: sharedIdentity,
    token: initToken,
  }
}

// Re-export alongside local declarations (tests EcmascriptModuleLocalsModule splitting!)
export { forwardRef as reexportedForwardRef } from './fake-react'
