// The re-export in `a.js` splits it into a facade and a locals module. `require` evaluates the
// facade first, which then imports the locals module.
it('reads a live binding while a facade is still importing its locals', () => {
  const a = require('./a.js')
  expect(a.aReadD()).toBe(1)
  expect(a.reexported).toBe(1)
  expect(require('./c.js').viaConstant).toBe(1)
})
