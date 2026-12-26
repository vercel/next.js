describe('next default export', () => {
  it('exposes createServer as both module.exports and default', () => {
    const next = require('next')

    expect(typeof next).toBe('function')
    // `import next from 'next'` compiled to CommonJS without esModuleInterop
    // calls `require('next').default`, as does `next.default()` in Node ESM.
    expect(next.default).toBe(next)
  })
})
