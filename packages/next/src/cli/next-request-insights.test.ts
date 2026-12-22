import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

jest.mock('../server/config', () => ({
  loadDistDirForDevServer: jest.fn(),
}))

import { loadDistDirForDevServer } from '../server/config'
import { listRequestInsights } from './next-request-insights'

const mockLoadDistDir = loadDistDirForDevServer as jest.MockedFunction<
  typeof loadDistDirForDevServer
>

describe('next-request-insights dev server discovery', () => {
  const originalFetch = global.fetch
  const originalExit = process.exit
  let tempDir: string
  let logSpy: jest.SpyInstance
  let errorSpy: jest.SpyInstance

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'next-ri-discovery-'))
    mockLoadDistDir.mockReset()
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    global.fetch = jest.fn(
      async () => new Response(JSON.stringify({ requests: [] }))
    ) as typeof fetch
  })

  afterEach(() => {
    global.fetch = originalFetch
    process.exit = originalExit
    logSpy.mockRestore()
    errorSpy.mockRestore()
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it('uses .next/dev/lock without loading next.config when a live server is reachable', async () => {
    const lockDir = path.join(tempDir, '.next', 'dev')
    fs.mkdirSync(lockDir, { recursive: true })
    fs.writeFileSync(
      path.join(lockDir, 'lock'),
      JSON.stringify({
        pid: process.pid,
        port: 3002,
        hostname: '127.0.0.1',
        appUrl: 'http://127.0.0.1:3002',
        startedAt: Date.now(),
      })
    )

    const result = await listRequestInsights(
      { sort: 'newest', limit: 10 },
      tempDir
    )

    expect(result).toEqual({ loadedConfig: false })
    expect(mockLoadDistDir).not.toHaveBeenCalled()
    expect(global.fetch).toHaveBeenCalledWith(
      new URL('http://127.0.0.1:3002/_next/development/request-insights')
    )
  })

  it('exits without loading next.config when the default server returns a 404 JSON error', async () => {
    const lockDir = path.join(tempDir, '.next', 'dev')
    fs.mkdirSync(lockDir, { recursive: true })
    fs.writeFileSync(
      path.join(lockDir, 'lock'),
      JSON.stringify({
        pid: process.pid,
        port: 3002,
        hostname: '127.0.0.1',
        appUrl: 'http://127.0.0.1:3002',
        startedAt: Date.now(),
      })
    )
    const disabledMessage =
      'Request Insights is not enabled. Set experimental.requestInsights = true and restart next dev.'
    global.fetch = jest.fn(
      async () =>
        new Response(JSON.stringify({ error: disabledMessage }), {
          status: 404,
        })
    ) as typeof fetch
    const exitError = new Error('process.exit')
    process.exit = jest.fn(() => {
      throw exitError
    }) as unknown as typeof process.exit

    await expect(
      listRequestInsights({ sort: 'newest', limit: 10 }, tempDir)
    ).rejects.toThrow(exitError)

    expect(mockLoadDistDir).not.toHaveBeenCalled()
    expect(errorSpy).toHaveBeenCalledWith(disabledMessage)
    expect(process.exit).toHaveBeenCalledWith(1)
  })

  it('falls back to loadDistDirForDevServer when a stale .next/dev/lock is unreachable', async () => {
    const defaultLockDir = path.join(tempDir, '.next', 'dev')
    fs.mkdirSync(defaultLockDir, { recursive: true })
    fs.writeFileSync(
      path.join(defaultLockDir, 'lock'),
      JSON.stringify({
        pid: process.pid,
        port: 1,
        hostname: 'localhost',
        appUrl: 'http://localhost:1',
        startedAt: 0,
      })
    )

    const customLockDir = path.join(tempDir, 'build', 'dev')
    fs.mkdirSync(customLockDir, { recursive: true })
    fs.writeFileSync(
      path.join(customLockDir, 'lock'),
      JSON.stringify({
        pid: process.pid,
        port: 3003,
        hostname: '127.0.0.1',
        appUrl: 'http://127.0.0.1:3003',
        startedAt: Date.now(),
      })
    )

    mockLoadDistDir.mockResolvedValue({
      distDir: path.join('build', 'dev'),
    })
    global.fetch = jest.fn(async (input) => {
      if (String(input).startsWith('http://localhost:1/')) {
        throw new TypeError('fetch failed')
      }
      return new Response(JSON.stringify({ requests: [] }))
    }) as typeof fetch

    const result = await listRequestInsights(
      { sort: 'newest', limit: 10 },
      tempDir
    )

    expect(result).toEqual({ loadedConfig: true })
    expect(mockLoadDistDir).toHaveBeenCalledWith(tempDir)
    expect(global.fetch).toHaveBeenLastCalledWith(
      new URL('http://127.0.0.1:3003/_next/development/request-insights')
    )
  })

  it('falls back to loadDistDirForDevServer for a custom distDir', async () => {
    const customLockDir = path.join(tempDir, '.custom-next', 'dev')
    fs.mkdirSync(customLockDir, { recursive: true })
    fs.writeFileSync(
      path.join(customLockDir, 'lock'),
      JSON.stringify({
        pid: process.pid,
        port: 3003,
        hostname: '127.0.0.1',
        appUrl: 'http://127.0.0.1:3003',
        startedAt: Date.now(),
      })
    )
    mockLoadDistDir.mockResolvedValue({
      distDir: path.join('.custom-next', 'dev'),
    })

    const result = await listRequestInsights(
      { sort: 'newest', limit: 10 },
      tempDir
    )

    expect(result).toEqual({ loadedConfig: true })
    expect(mockLoadDistDir).toHaveBeenCalledWith(tempDir)
    expect(global.fetch).toHaveBeenCalledWith(
      new URL('http://127.0.0.1:3003/_next/development/request-insights')
    )
  })
})
