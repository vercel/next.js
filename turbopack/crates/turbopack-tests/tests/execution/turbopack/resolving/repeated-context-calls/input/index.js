import contextA from './calls.js?a'
import contextB from './calls.js?b'

it('should support repeated require.context() calls with the same arguments', () => {
  const a = require.context('./dir', false, /\.js$/)
  const b = require.context('./dir', false, /\.js$/)
  expect(a.keys()).toEqual(['./a.js'])
  expect(b.keys()).toEqual(['./a.js'])
  expect(a('./a.js').default).toBe('a')
  expect(b('./a.js')).toBe(a('./a.js'))
})

it('should keep calls with different arguments apart', () => {
  const js = require.context('./dir', false, /\.js$/)
  const none = require.context('./dir', false, /\.css$/)
  expect(js.keys()).toEqual(['./a.js'])
  expect(none.keys()).toEqual([])
})

it('should support repeated import.meta.glob() calls with the same arguments', async () => {
  const eagerA = import.meta.glob('./dir/*.js', { eager: true })
  const eagerB = import.meta.glob('./dir/*.js', { eager: true })
  expect(eagerA['./dir/a.js'].default).toBe('a')
  expect(eagerB['./dir/a.js'].default).toBe('a')

  const lazyA = import.meta.glob('./dir/*.js')
  const lazyB = import.meta.glob('./dir/*.js')
  expect((await lazyA['./dir/a.js']()).default).toBe('a')
  expect((await lazyB['./dir/a.js']()).default).toBe('a')
})

it('should support repeated dynamic requests', async () => {
  const name = ['a'][Math.floor(Math.random())]
  const a = await import(`./dir/${name}.js`)
  const b = await import(`./dir/${name}.js`)
  expect(a.default).toBe('a')
  expect(b.default).toBe('a')
  expect(require(`./dir/${name}.js`)).toBe(require(`./dir/${name}.js`))
})

it('should support the same calls in a file imported with different queries', () => {
  const expected = { context: ['./a.js'], glob: ['./dir/a.js'] }
  expect(contextA).toEqual(expected)
  expect(contextB).toEqual(expected)
})
