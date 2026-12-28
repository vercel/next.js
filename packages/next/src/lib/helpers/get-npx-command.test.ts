import { execSync } from 'child_process'
import { getNpxCommand } from './get-npx-command'
import { getPkgManager } from './get-pkg-manager'

jest.mock('child_process', () => ({
  execSync: jest.fn(),
}))

jest.mock('./get-pkg-manager', () => ({
  getPkgManager: jest.fn(),
}))

describe('getNpxCommand', () => {
  const mockedExecSync = jest.mocked(execSync)
  const mockedGetPkgManager = jest.mocked(getPkgManager)

  beforeEach(() => {
    jest.resetAllMocks()
  })

  it('returns npx --yes for Yarn 1 (1.22.22)', () => {
    mockedGetPkgManager.mockReturnValue('yarn')
    mockedExecSync.mockReturnValue('1.22.22\n')

    expect(getNpxCommand('/repo/app')).toBe('npx --yes')
    expect(mockedExecSync).toHaveBeenCalledWith('yarn --version', {
      cwd: '/repo/app',
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  })

  it('returns yarn --quiet dlx for Yarn 2+', () => {
    mockedGetPkgManager.mockReturnValue('yarn')
    mockedExecSync.mockReturnValue('4.5.1\n')

    expect(getNpxCommand('/repo/app')).toBe('yarn --quiet dlx')
  })

  it('falls back to npx --yes when checking yarn --version fails', () => {
    mockedGetPkgManager.mockReturnValue('yarn')
    mockedExecSync.mockImplementation(() => {
      throw new Error('yarn not found')
    })

    expect(getNpxCommand('/repo/app')).toBe('npx --yes')
  })

  it('returns pnpm dlx for pnpm and npx --yes for npm', () => {
    mockedGetPkgManager.mockReturnValue('pnpm')
    expect(getNpxCommand('/repo/app')).toBe('pnpm --loglevel=error dlx')

    mockedGetPkgManager.mockReturnValue('npm')
    expect(getNpxCommand('/repo/app')).toBe('npx --yes')
  })
})
