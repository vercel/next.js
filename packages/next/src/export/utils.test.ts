import { formatLoggedExportPath } from './utils'

describe('formatLoggedExportPath', () => {
  it('leaves benign paths unchanged', () => {
    expect(formatLoggedExportPath('/page/[id]')).toBe('/page/[id]')
    expect(formatLoggedExportPath('/index: /')).toBe('/index: /')
  })

  it('preserves both paths in a nested route label', () => {
    const path = '/default/mixed-server-client/connection-and-use-search-params'
    const label = `${path}/page: ${path}`
    expect(formatLoggedExportPath(label)).toBe(label)
  })

  it('escapes newlines, carriage returns, tabs, and escape characters', () => {
    expect(formatLoggedExportPath('/p\nforged')).toBe('/p\\nforged')
    expect(formatLoggedExportPath('/p\rforged')).toBe('/p\\rforged')
    expect(formatLoggedExportPath('/p\tforged')).toBe('/p\\tforged')
    expect(formatLoggedExportPath('/p\x1b[31mforged')).toBe(
      '/p\\u001b[31mforged'
    )
  })

  it('escapes other control characters', () => {
    expect(formatLoggedExportPath('/p\x00forged')).toBe('/p\\u0000forged')
    expect(formatLoggedExportPath('/p\x7fforged')).toBe('/p\\u007fforged')
    expect(formatLoggedExportPath('/p\x9bforged')).toBe('/p\\u009bforged')
  })

  it('truncates long paths without leaving control characters', () => {
    const formatted = formatLoggedExportPath('/' + 'a'.repeat(2048) + '\n')
    expect(formatted).toHaveLength(1024)
    expect(formatted.endsWith('…')).toBe(true)

    // eslint-disable-next-line no-control-regex
    expect(formatted).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/)
  })

  it('bounds the log output when escaping expands a path', () => {
    const formatted = formatLoggedExportPath('/' + '\x1b'.repeat(300))
    expect(formatted).toHaveLength(1024)
    expect(formatted.startsWith('/\\u001b')).toBe(true)
    expect(formatted.endsWith('…')).toBe(true)
  })

  it('never returns literal control characters', () => {
    const formatted = formatLoggedExportPath('/p\n\r\t\x00\x1b\x7f\x9b/end')
    // eslint-disable-next-line no-control-regex
    expect(formatted).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/)
  })
})
