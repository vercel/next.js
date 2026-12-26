import styles from './special.module.css'
import * as namespace from './special.module.css'
import {
  '__proto__' as proto,
  constructor as ctor,
  toString as toStr,
} from './special.module.css'
import * as plainNamespace from './plain.module.css'

const SPECIAL = ['__proto__', 'constructor', 'toString']

// The generated class name for the local class `name` is a hash prefix followed by `_<name>`.
function expectGenerated(value, name) {
  expect(typeof value).toBe('string')
  expect(value.split(' ')).toHaveLength(1)
  expect(value.endsWith(`_${name}`)).toBe(true)
  expect(value).not.toBe(name)
}

it('keeps classes named like Object.prototype members as own data properties', () => {
  for (const name of SPECIAL) {
    const descriptor = Object.getOwnPropertyDescriptor(styles, name)
    expect(descriptor).toBeDefined()
    expect('value' in descriptor).toBe(true)
    expect(descriptor.get).toBeUndefined()
    expect(descriptor.set).toBeUndefined()
    expectGenerated(descriptor.value, name)
  }
})

it('gives every special class a distinct generated name', () => {
  const values = [...SPECIAL, 'plain'].map((name) => styles[name])
  expect(new Set(values).size).toBe(values.length)
  expectGenerated(styles.plain, 'plain')
})

it('does not change the prototype of the class map', () => {
  expect(Object.getPrototypeOf(styles)).toBe(Object.prototype)
})

it('composes a special class', () => {
  const [own, composed] = styles.composed.split(' ')
  expectGenerated(own, 'composed')
  expect(composed).toBe(styles.__proto__)
})

it('exports classes named like Object.prototype members as named exports', () => {
  expect(proto).toBe(Object.getOwnPropertyDescriptor(styles, '__proto__').value)
  expect(ctor).toBe(
    Object.getOwnPropertyDescriptor(styles, 'constructor').value
  )
  expect(toStr).toBe(Object.getOwnPropertyDescriptor(styles, 'toString').value)
  expectGenerated(proto, '__proto__')
  expectGenerated(ctor, 'constructor')
  expectGenerated(toStr, 'toString')
})

it('defines classes named like Object.prototype members on the namespace', () => {
  for (const name of SPECIAL) {
    const descriptor = Object.getOwnPropertyDescriptor(namespace, name)
    expect(descriptor).toBeDefined()
    expect(namespace[name]).toBe(
      Object.getOwnPropertyDescriptor(styles, name).value
    )
  }
  expect(namespace.default).toBe(styles)
})

it('does not change the prototype of the namespace', () => {
  expect(Object.getPrototypeOf(namespace)).toBe(
    Object.getPrototypeOf(plainNamespace)
  )
})
