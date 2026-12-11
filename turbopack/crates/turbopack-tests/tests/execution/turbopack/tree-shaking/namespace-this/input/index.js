import * as lib from './lib'
import { getThis as namedGetThis } from './lib'
import * as barrel from './barrel'
import * as starBarrel from './star-barrel'
import * as shaken from './shaken'
import * as esmCycle from './esm-cycle'

it('preserves full namespace as this for namespace member calls', () => {
  expect(lib.read()).toBe(42)
  expect(lib['read']()).toBe(42)
  // prettier-ignore
  expect((lib.read)()).toBe(42)
  expect(lib?.read()).toBe(42)
  expect(lib?.['read']()).toBe(42)
  expect(lib.read?.()).toBe(42)
  expect(lib.readExpr()).toBe(42)
  expect(lib.readArrow()).toBe(42)
  expect(lib.readDefaultParam()).toBe(42)
  expect(lib.readTag`val`).toBe('val:42')
  expect(lib.readRenamed()).toBe(42)
  expect(lib.default()).toBe(42)
})

it('preserves undefined this for detached, indirect, and named calls', () => {
  expect(namedGetThis()).toBe(undefined)
  // prettier-ignore
  expect((0, lib.getThis)()).toBe(undefined)
  const detached = lib.getThis
  expect(detached()).toBe(undefined)
})

it('preserves barrel namespace as this across re-exports and mixed CJS cycles', () => {
  expect(barrel.readFromThis()).toBe('barrel-sibling')
  expect(starBarrel.readFromThis()).toBe('star-sibling')
  expect(esmCycle.viaCjs()).toBe('from-cjs:esm-cjs-cycle')
})

it('still narrows non-this exports on modules that also export this-using functions', () => {
  expect(shaken.pure()).toBe('pure')
  expect(shaken.nestedFn()).toBe(true)
  expect(shaken.arrow()).toBe('undefined')
  expect(shaken.unusedSecretUsed).toBe(false)
})
