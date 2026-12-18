import { applyOomScoreAdj } from './oom-score'

describe('applyOomScoreAdj', () => {
  it("writes the value to the process's oom_score_adj on Linux", () => {
    const writeFile = jest.fn()
    expect(applyOomScoreAdj('1000', 'linux', writeFile)).toBe(true)
    expect(writeFile).toHaveBeenCalledWith('/proc/self/oom_score_adj', '1000')
  })

  it('does nothing without a value or outside Linux', () => {
    const writeFile = jest.fn()
    expect(applyOomScoreAdj(undefined, 'linux', writeFile)).toBe(false)
    expect(applyOomScoreAdj('', 'linux', writeFile)).toBe(false)
    expect(applyOomScoreAdj('1000', 'darwin', writeFile)).toBe(false)
    expect(applyOomScoreAdj('1000', 'win32', writeFile)).toBe(false)
    expect(writeFile).not.toHaveBeenCalled()
  })

  it('only raises the value within the kernel range', () => {
    const writeFile = jest.fn()
    for (const value of ['0', '-100', '1001', '12abc', '1e3', ' 500']) {
      expect(applyOomScoreAdj(value, 'linux', writeFile)).toBe(false)
    }
    expect(writeFile).not.toHaveBeenCalled()
  })

  it('ignores a failed write', () => {
    const writeFile = jest.fn(() => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
    })
    expect(applyOomScoreAdj('1000', 'linux', writeFile)).toBe(false)
  })
})
