import { getClientEntryPath } from './next-dir-paths'

jest.mock('path', () => jest.requireActual('path').win32)

describe('getClientEntryPath', () => {
  it('keeps an absolute request when Next.js is on another drive', () => {
    expect(getClientEntryPath('C:\\app', 'D:\\next\\client\\next.js')).toBe(
      'D:/next/client/next.js'
    )
  })

  it('prefixes relative requests on the same drive', () => {
    expect(getClientEntryPath('C:\\app', 'C:\\app\\client\\next.js')).toBe(
      './client/next.js'
    )
  })
})
