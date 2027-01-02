// `require` has to be detected through variables, so that the requests below are resolved and
// bundled.

it('should detect an alias of require', () => {
  const r = require
  expect(r('./dir/a')).toBe('a')
})

it('should detect require.context on an alias of require', () => {
  const r = require
  const context = r.context('./dir', false, /\.js$/)
  expect(context.keys()).toEqual(['./a.js'])
  expect(context('./a.js')).toBe('a')
})

it('should detect an alias of an alias', () => {
  const r = require
  const s = r
  const t = s
  expect(t('./dir/a')).toBe('a')
  expect(t.context('./dir', true, /a\.js$/).keys()).toEqual(['./a.js'])
})

it('should detect an alias of a member', () => {
  const resolve = require.resolve
  expect(resolve('./dir/a')).toBe(require.resolve('./dir/a'))
})

it('should detect an alias returned from a function', () => {
  const get = () => require
  expect(get()('./dir/a')).toBe('a')
})
