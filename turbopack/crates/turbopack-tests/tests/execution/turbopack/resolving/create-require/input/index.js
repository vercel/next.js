import { createRequire } from 'node:module'

it('createRequire with import.meta.url works', () => {
  const require = createRequire(import.meta.url)
  const foo = require('./sub/foo.js')
  expect(foo).toBe('foo')
})

it('createRequire with URL to current directory works', () => {
  const require = createRequire(new URL('.', import.meta.url))
  const bar = require('./bar.cjs')
  expect(bar).toBe('bar')
})

it('createRequire with URL to subdirectory works', () => {
  const require = createRequire(new URL('./sub/', import.meta.url))
  const foo = require('./foo.js')
  const baz = require('./baz.cjs')
  expect(foo).toBe('foo')
  expect(baz).toBe('baz')
})
