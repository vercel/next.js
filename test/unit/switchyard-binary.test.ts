import { execFileSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { findSwitchyardBinary } from 'next/dist/server/lib/switchyard-binary'
import { SWITCHYARD_BINARY_ENV } from 'next/dist/server/lib/switchyard-env'

const { nodeFileTrace } = require('next/dist/compiled/@vercel/nft') as {
  nodeFileTrace: (
    files: string[],
    opts?: { base?: string }
  ) => Promise<{ fileList: Set<string> }>
}

describe('findSwitchyardBinary', () => {
  it('resolves the Switchyard binary from @next/swc-* on darwin', () => {
    const expected =
      '/node_modules/@next/swc-darwin-arm64/switchyard-darwin-arm64'
    const result = findSwitchyardBinary({
      env: { NODE_ENV: 'production' },
      platform: 'darwin',
      arch: 'arm64',
      exists: (p) => p === expected,
      resolvePackage: (specifier) =>
        specifier === '@next/swc-darwin-arm64/switchyard-darwin-arm64'
          ? expected
          : undefined,
    })

    expect(result).toEqual({ source: 'package', path: expected })
  })

  it('resolves the Switchyard binary from @next/swc-linux-*-musl when gnu is absent', () => {
    const expected =
      '/node_modules/@next/swc-linux-x64-musl/switchyard-linux-amd64'
    const result = findSwitchyardBinary({
      env: { NODE_ENV: 'production' },
      platform: 'linux',
      arch: 'x64',
      exists: (p) => p === expected,
      resolvePackage: (specifier) =>
        specifier === '@next/swc-linux-x64-musl/switchyard-linux-amd64'
          ? expected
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
        '/node_modules/@next/swc-linux-x64-gnu/switchyard-linux-amd64',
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
        '/node_modules/@next/swc-linux-x64-gnu/switchyard-linux-amd64',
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

  it('traces the @next/swc-* Switchyard binary with @vercel/nft without tracing next-swc.*.node', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchyard-nft-'))
    try {
      const nextLibDir = path.join(dir, 'node_modules/next/dist/server/lib')
      const nextSwitchyardDir = path.join(
        dir,
        'node_modules/next/dist/server/switchyard'
      )
      const swcDir = path.join(dir, 'node_modules/@next/swc-linux-x64-gnu')
      fs.mkdirSync(nextLibDir, { recursive: true })
      fs.mkdirSync(nextSwitchyardDir, { recursive: true })
      fs.mkdirSync(swcDir, { recursive: true })

      const repoNextDist = path.join(__dirname, '../../packages/next/dist')
      fs.copyFileSync(
        path.join(repoNextDist, 'server/lib/switchyard-binary.js'),
        path.join(nextLibDir, 'switchyard-binary.js')
      )
      fs.copyFileSync(
        path.join(repoNextDist, 'server/lib/switchyard-env.js'),
        path.join(nextLibDir, 'switchyard-env.js')
      )
      fs.copyFileSync(
        path.join(repoNextDist, 'server/switchyard/targets.json'),
        path.join(nextSwitchyardDir, 'targets.json')
      )
      fs.writeFileSync(
        path.join(swcDir, 'package.json'),
        JSON.stringify({
          name: '@next/swc-linux-x64-gnu',
          version: '16.6.0-canary.1',
          main: 'next-swc.linux-x64-gnu.node',
        })
      )
      fs.writeFileSync(path.join(swcDir, 'switchyard-linux-amd64'), 'binary')
      fs.writeFileSync(path.join(swcDir, 'next-swc.linux-x64-gnu.node'), 'swc')

      const trace = await nodeFileTrace(
        [path.join(nextLibDir, 'switchyard-binary.js')],
        { base: dir }
      )
      const files = [...trace.fileList].map((f) => f.replace(/\\/g, '/'))

      expect(files).toContain(
        'node_modules/@next/swc-linux-x64-gnu/switchyard-linux-amd64'
      )
      expect(files).not.toContain(
        'node_modules/@next/swc-linux-x64-gnu/next-swc.linux-x64-gnu.node'
      )
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('resolves Switchyard via the default require.resolve path without mocking resolvePackage', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchyard-resolve-'))
    try {
      const nextLibDir = path.join(dir, 'node_modules/next/dist/server/lib')
      const nextSwitchyardDir = path.join(
        dir,
        'node_modules/next/dist/server/switchyard'
      )
      const linuxSwcDir = path.join(dir, 'node_modules/@next/swc-linux-x64-gnu')
      const darwinSwcDir = path.join(dir, 'node_modules/@next/swc-darwin-arm64')
      fs.mkdirSync(nextLibDir, { recursive: true })
      fs.mkdirSync(nextSwitchyardDir, { recursive: true })
      fs.mkdirSync(linuxSwcDir, { recursive: true })
      fs.mkdirSync(darwinSwcDir, { recursive: true })

      const repoNextDist = path.join(__dirname, '../../packages/next/dist')
      fs.copyFileSync(
        path.join(repoNextDist, 'server/lib/switchyard-binary.js'),
        path.join(nextLibDir, 'switchyard-binary.js')
      )
      fs.copyFileSync(
        path.join(repoNextDist, 'server/lib/switchyard-env.js'),
        path.join(nextLibDir, 'switchyard-env.js')
      )
      fs.copyFileSync(
        path.join(repoNextDist, 'server/switchyard/targets.json'),
        path.join(nextSwitchyardDir, 'targets.json')
      )
      fs.writeFileSync(
        path.join(linuxSwcDir, 'package.json'),
        JSON.stringify({ name: '@next/swc-linux-x64-gnu', version: '1.0.0' })
      )
      fs.writeFileSync(
        path.join(linuxSwcDir, 'switchyard-linux-amd64'),
        'binary'
      )
      fs.writeFileSync(
        path.join(darwinSwcDir, 'package.json'),
        JSON.stringify({ name: '@next/swc-darwin-arm64', version: '1.0.0' })
      )
      fs.writeFileSync(
        path.join(darwinSwcDir, 'switchyard-darwin-arm64'),
        'binary'
      )

      const modPath = path.join(nextLibDir, 'switchyard-binary.js')
      const script = `
        const fs = require('fs');
        const { findSwitchyardBinary } = require(${JSON.stringify(modPath)});
        console.log(JSON.stringify({
          linux: findSwitchyardBinary({ env: {}, platform: 'linux', arch: 'x64', exists: fs.existsSync }),
          darwin: findSwitchyardBinary({ env: {}, platform: 'darwin', arch: 'arm64', exists: fs.existsSync }),
        }));
      `
      const stdout = execFileSync(process.execPath, ['-e', script], {
        cwd: dir,
        encoding: 'utf8',
      })
      const parsed = JSON.parse(stdout)
      expect(parsed.linux).toEqual({
        source: 'package',
        path: fs.realpathSync(path.join(linuxSwcDir, 'switchyard-linux-amd64')),
      })
      expect(parsed.darwin).toEqual({
        source: 'package',
        path: fs.realpathSync(
          path.join(darwinSwcDir, 'switchyard-darwin-arm64')
        ),
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
