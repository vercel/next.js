import { esm, esmPlain, loadInvalidCjs, loadInvalidEsm } from 'esm-package'
import { auto, autoPlain } from 'auto-package'
import * as strictDefault from './strict-default.mjs'
import * as autoDefault from './auto-default.js'
import * as cycle from './cjs-cycle/index.js'

it('should have the commonjs module as default export in specified ESM', () => {
  expect(esm).toMatchObject({
    __esModule: true,
    named: 'named',
  })
  expect(esmPlain).toMatchObject({
    named: 'named',
  })
})

it('should not have the commonjs module as default export in specified ESM', () => {
  expect(auto).toMatchObject({
    __esModule: true,
    named: 'named',
  })
  expect(autoPlain).toMatchObject({
    named: 'named',
  })
})

it('should use module.exports as default export in specified ESM, even with a default key', async () => {
  expect(strictDefault.imported.color).toBe('red')
  expect(strictDefault.imported.default).toBe('main')
  expect(strictDefault.color).toBe('red')
  expect(strictDefault.reexported.color).toBe('red')
  expect(await strictDefault.loadDefault()).toBe(strictDefault.imported)
  expect(strictDefault.throughBarrel).toBe('main')
})

it('should see exports added after a circular import', () => {
  expect(cycle.readThroughImporter()).toBe('late')
})

it('should keep honouring __esModule in automatic mode', () => {
  expect(autoDefault.imported).toBe('main')
})

it('should error for invalid esm exports', async () => {
  let value = await loadInvalidEsm()
  expect(value).toMatchObject({
    __esModule: true,
  })
})

it('should error for invalid cjs exports', async () => {
  let value = await loadInvalidCjs()
  expect(value).toMatchObject({
    __esModule: true,
    named: 'named',
  })
})
