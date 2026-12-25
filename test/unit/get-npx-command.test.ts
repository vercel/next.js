import { execSync } from 'child_process'
import { getNpxCommand } from 'next/dist/lib/helpers/get-npx-command'
import { getPkgManager } from 'next/dist/lib/helpers/get-pkg-manager'

jest.mock('child_process', () => ({
  execSync: jest.fn(),
}))

jest.mock('next/dist/lib/helpers/get-pkg-manager', () => ({
  getPkgManager: jest.fn(),
}))

describe('getNpxCommand', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('falls back to npx --yes on Yarn 1', () => {
    jest.mocked(getPkgManager).mockReturnValue('yarn')
    jest.mocked(execSync).mockReturnValue('1.22.22\n')

    expect(getNpxCommand('/tmp/yarn1-app')).toBe('npx --yes')
    expect(execSync).toHaveBeenCalledWith('yarn --version', {
      cwd: '/tmp/yarn1-app',
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  })

  it('uses yarn --quiet dlx on Yarn 2+', () => {
    jest.mocked(getPkgManager).mockReturnValue('yarn')
    jest.mocked(execSync).mockReturnValue('4.12.0\n')

    expect(getNpxCommand('/tmp/yarn4-app')).toBe('yarn --quiet dlx')
  })

  it('falls back to npx --yes when yarn --version fails', () => {
    jest.mocked(getPkgManager).mockReturnValue('yarn')
    jest.mocked(execSync).mockImplementation(() => {
      throw new Error('yarn unavailable')
    })

    expect(getNpxCommand('/tmp/yarn-missing')).toBe('npx --yes')
  })

  it('returns pnpm dlx for pnpm and npx --yes for npm', () => {
    jest.mocked(getPkgManager).mockReturnValue('pnpm')
    expect(getNpxCommand('/tmp/pnpm-app')).toBe('pnpm --loglevel=error dlx')

    jest.mocked(getPkgManager).mockReturnValue('npm')
    expect(getNpxCommand('/tmp/npm-app')).toBe('npx --yes')
  })
})
