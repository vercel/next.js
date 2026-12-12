import top from './top.module.css'
import local from './local.module.css'
import x from './x.module.css'
import y from './y.module.css'

const COUNT = 16

// The class names `name` of `styles` expands to, without the generated prefix.
function classes(styles, name) {
  expect(typeof styles[name]).toBe('string')
  return styles[name].split(' ').map((className) => {
    const match = /_([a-z]+\d*)$/.exec(className)
    expect(match).not.toBeNull()
    return match[1]
  })
}

function range(prefix) {
  return Array.from({ length: COUNT }, (_, i) => `${prefix}${i}`)
}

const leaves = ['all', ...range('l')]

it('expands composes shared across modules once, in pre-order', () => {
  const [first, ...rest] = range('b')
  for (let i = 0; i < COUNT; i++) {
    expect(classes(top, `t${i}`)).toEqual([`t${i}`, first, ...leaves, ...rest])
  }
})

it('expands local composes shared within a module once, in pre-order', () => {
  expect(classes(local, 'v')).toEqual([
    'v',
    'u0',
    'shared',
    'base',
    'u1',
    'u2',
    'u3',
  ])
  expect(classes(local, 'u2')).toEqual(['u2', 'shared', 'base'])
})

it('expands a composes cycle that composes from a shared module', () => {
  expect(classes(x, 'x1')).toEqual(['x1', 'y1', 'x2', ...leaves])
  expect(classes(x, 'x2')).toEqual(['x2', ...leaves])
  expect(classes(y, 'y1')).toEqual(['y1', 'x2', ...leaves])
  expect(classes(y, 'y2')).toEqual(['y2', 'x1', 'y1', 'x2', ...leaves])
})
