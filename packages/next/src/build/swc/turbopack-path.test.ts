import { realpathSync } from 'fs'
import { serializeTurbopackPath } from './turbopack-path'

jest.mock('path', () => jest.requireActual('path').win32)

describe('serializeTurbopackPath', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('keeps absolute loader paths across drives', () => {
    expect(serializeTurbopackPath('C:\\app', 'D:\\lib\\a.js', 'loader')).toBe(
      'D:/lib/a.js'
    )
  })

  it.each(['loader', 'instrumentationInject'] as const)(
    'preserves package names and relative requests for %s',
    (kind) => {
      for (const request of ['pkg/module', '../local.js']) {
        expect(serializeTurbopackPath('C:\\app', request, kind)).toBe(request)
      }
      expect(
        serializeTurbopackPath('C:\\app', 'C:\\app\\lib\\a.js', kind)
      ).toBe('./lib/a.js')
    }
  )

  it('resolves an injected module on a substituted drive', () => {
    jest
      .spyOn(realpathSync, 'native')
      .mockReturnValueOnce('C:\\')
      .mockReturnValueOnce('C:\\app\\lib')
    expect(
      serializeTurbopackPath('C:\\app', 'X:\\tracing', 'instrumentationInject')
    ).toBe('./lib/tracing')
  })

  it('explains why a module on another volume cannot be injected', () => {
    jest
      .spyOn(realpathSync, 'native')
      .mockReturnValueOnce('C:\\')
      .mockReturnValueOnce('D:\\')
    expect(() =>
      serializeTurbopackPath('C:\\app', 'D:\\tracing', 'instrumentationInject')
    ).toThrow(/instrumentationInject.*across drives/)
  })
})
