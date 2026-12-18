import { applyOomScoreAdj } from './oom-score'

describe('applyOomScoreAdj', () => {
  it("raises the process's oom_score_adj to the maximum on Linux", () => {
    const writeFile = jest.fn()
    expect(applyOomScoreAdj(true, 'linux', writeFile)).toBe(true)
    expect(writeFile).toHaveBeenCalledWith('/proc/self/oom_score_adj', '1000')
  })

  it('does nothing when not enabled or outside Linux', () => {
    const writeFile = jest.fn()
    expect(applyOomScoreAdj(false, 'linux', writeFile)).toBe(false)
    expect(applyOomScoreAdj(true, 'darwin', writeFile)).toBe(false)
    expect(applyOomScoreAdj(true, 'win32', writeFile)).toBe(false)
    expect(writeFile).not.toHaveBeenCalled()
  })

  it('ignores a failed write', () => {
    const writeFile = jest.fn(() => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
    })
    expect(applyOomScoreAdj(true, 'linux', writeFile)).toBe(false)
  })
})
