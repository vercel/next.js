import styles from './special.module.css'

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
