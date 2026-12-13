import path from 'path'
import { findSwitchyardBinary } from 'next/dist/server/lib/switchyard-binary'
import { SWITCHYARD_BINARY_ENV } from 'next/dist/server/lib/switchyard-env'

describe('findSwitchyardBinary', () => {
  it('resolves the Switchyard binary from @next/swc-* on darwin', () => {
    const swcPkgJson = '/node_modules/@next/swc-darwin-arm64/package.json'
    const expected = path.join(
      path.dirname(swcPkgJson),
      'switchyard-darwin-arm64'
    )
    const result = findSwitchyardBinary({
      env: { NODE_ENV: 'production' },
      platform: 'darwin',
      arch: 'arm64',
      exists: (p) => p === expected,
      resolvePackage: (specifier) =>
        specifier === '@next/swc-darwin-arm64/package.json'
          ? swcPkgJson
          : undefined,
    })

    expect(result).toEqual({ source: 'package', path: expected })
  })

  it('resolves the Switchyard binary from @next/swc-linux-*-musl when gnu is absent', () => {
    const swcPkgJson = '/node_modules/@next/swc-linux-x64-musl/package.json'
    const expected = path.join(
      path.dirname(swcPkgJson),
      'switchyard-linux-amd64'
    )
    const result = findSwitchyardBinary({
      env: { NODE_ENV: 'production' },
      platform: 'linux',
      arch: 'x64',
      exists: (p) => p === expected,
      resolvePackage: (specifier) =>
        specifier === '@next/swc-linux-x64-musl/package.json'
          ? swcPkgJson
          : undefined,
    })

    expect(result).toEqual({ source: 'package', path: expected })
  })

  it('prefers override over bundled and package binaries', () => {
    const result = findSwitchyardBinary({
      env: {
        NODE_ENV: 'production',
        [SWITCHYARD_BINARY_ENV]: '/custom/switchyard',
      },
      platform: 'linux',
      arch: 'x64',
      exists: () => true,
      resolvePackage: () =>
        '/node_modules/@next/swc-linux-x64-gnu/package.json',
    })

    expect(result).toEqual({ source: 'override', path: '/custom/switchyard' })
  })

  it('prefers a locally bundled binary over @next/swc-*', () => {
    const result = findSwitchyardBinary({
      env: { NODE_ENV: 'production' },
      platform: 'linux',
      arch: 'x64',
      exists: () => true,
      resolvePackage: () =>
        '/node_modules/@next/swc-linux-x64-gnu/package.json',
    })

    expect(result).toMatchObject({ source: 'bundled' })
  })

  it('returns an error when neither bundled nor package binary exists', () => {
    const result = findSwitchyardBinary({
      env: { NODE_ENV: 'production' },
      platform: 'linux',
      arch: 'x64',
      exists: () => false,
      resolvePackage: () => undefined,
    })

    expect(result).toMatchObject({
      error: expect.stringContaining('missing the Switchyard binary'),
    })
  })
})
