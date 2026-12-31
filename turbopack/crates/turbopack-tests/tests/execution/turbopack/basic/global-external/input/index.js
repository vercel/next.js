import foo from 'testGlobalExternalValue'
import esModuleDefault, { bar as esModuleBar } from 'testGlobalExternalEsModule'

it('should access global external values', () => {
  expect(foo).toEqual({ bar: '11' })
  expect(foo.bar).toBe('11')
})

it('should keep the __esModule interop for global external values', () => {
  expect(esModuleDefault).toBe('inner')
  expect(esModuleBar).toBe('22')
})
