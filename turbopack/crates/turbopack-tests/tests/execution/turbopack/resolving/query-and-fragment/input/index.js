it('preserves query and fragment identity across directory and package main resolution', () => {
  expect(require('./dir?a')).not.toBe(require('./dir?b'))
  expect(require('./dir#a')).not.toBe(require('./dir#b'))
  expect(require('pkg-main?a')).not.toBe(require('pkg-main?b'))
  expect(require('pkg-main#a')).not.toBe(require('pkg-main#b'))
})

it('does not reapply a fragment consumed by a literal directory name', () => {
  expect(require('./literal-hash#dir')).toBe(
    require('./literal-hash#dir/index.js')
  )
})

it('includes query and fragment when matching package exports', () => {
  expect(require('pkg-exports/sub')).toBe('exported')
  expect(require('pkg-exports/queried?q=1')).toBe('exported')
  expect(require('pkg-exports/fragmented#h')).toBe('exported')
  expect(require('pkg-exports/both?q=1#h')).toBe('exported')

  expect(() => require('pkg-exports/sub?q=1')).toThrow()
  expect(() => require('pkg-exports/sub#h')).toThrow()
})
