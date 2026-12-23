import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

jest.mock('../server/config', () => ({
  loadDistDirForDevServer: jest.fn(),
}))

import { loadDistDirForDevServer } from '../server/config'
import {
  discoverDevServer,
  getDevServerPointerPath,
  writeDevServerPointer,
} from './dev-server-discovery'

const mockLoadDistDir = loadDistDirForDevServer as jest.MockedFunction<
  typeof loadDistDirForDevServer
>

describe('dev-server-discovery', () => {
  let tempRoot: string
  let projectDir: string
  let pointerDir: string
  const cleanups: Array<() => void> = []

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'next-dev-discovery-'))
    projectDir = path.join(tempRoot, 'app')
    pointerDir = path.join(tempRoot, 'pointers')
    fs.mkdirSync(projectDir, { recursive: true })
    mockLoadDistDir.mockReset()
  })

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) {
      cleanup()
    }
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  function writeLockfile(
    distDir: string,
    info: { pid: number; port: number; appUrl: string; startedAt: number }
  ) {
    const lockDir = path.join(projectDir, distDir)
    fs.mkdirSync(lockDir, { recursive: true })
    fs.writeFileSync(
      path.join(lockDir, 'lock'),
      JSON.stringify({
        hostname: '127.0.0.1',
        ...info,
      })
    )
  }

  it('discovers a running server via its verified pointer without loading next.config', async () => {
    const startedAt = Date.now()
    const distDir = path.join('build', 'dev')
    // Even if a stale default lockfile with a live PID exists, the pointer
    // directs discovery to the active custom distDir lockfile.
    writeLockfile(path.join('.next', 'dev'), {
      pid: process.pid,
      port: 1,
      appUrl: 'http://localhost:1',
      startedAt: 0,
    })
    writeLockfile(distDir, {
      pid: process.pid,
      port: 3002,
      appUrl: 'http://127.0.0.1:3002',
      startedAt,
    })
    cleanups.push(
      writeDevServerPointer({
        projectDir,
        distDir,
        pid: process.pid,
        startedAt,
        pointerDir,
      })
    )

    const result = await discoverDevServer(projectDir, { pointerDir })

    expect(mockLoadDistDir).not.toHaveBeenCalled()
    expect(result).toEqual({
      found: true,
      server: expect.objectContaining({
        url: new URL('http://127.0.0.1:3002'),
        distDir,
        loadedConfig: false,
      }),
    })
  })

  it('removes the pointer on cleanup only when it still matches the server instance', () => {
    const pointerPath = getDevServerPointerPath(projectDir, pointerDir)
    const cleanupFirst = writeDevServerPointer({
      projectDir,
      distDir: path.join('.next', 'dev'),
      pid: process.pid,
      startedAt: 100,
      pointerDir,
    })
    expect(fs.existsSync(pointerPath)).toBe(true)

    // A restarted server overwrites the pointer with a newer startedAt.
    const cleanupSecond = writeDevServerPointer({
      projectDir,
      distDir: path.join('build', 'dev'),
      pid: process.pid,
      startedAt: 200,
      pointerDir,
    })
    cleanups.push(cleanupSecond)

    // Old server cleanup must not delete the newer server's pointer.
    cleanupFirst()
    expect(fs.existsSync(pointerPath)).toBe(true)

    cleanupSecond()
    expect(fs.existsSync(pointerPath)).toBe(false)
  })

  it('ignores a pointer whose lockfile identity does not match and falls back to next.config', async () => {
    const distDir = path.join('build', 'dev')
    writeLockfile(distDir, {
      pid: process.pid,
      port: 3003,
      appUrl: 'http://127.0.0.1:3003',
      startedAt: 200,
    })
    // Pointer references an older startedAt than the lockfile.
    cleanups.push(
      writeDevServerPointer({
        projectDir,
        distDir,
        pid: process.pid,
        startedAt: 100,
        pointerDir,
      })
    )
    mockLoadDistDir.mockResolvedValue({ distDir })

    const result = await discoverDevServer(projectDir, {
      pointerDir,
      timeoutMs: 100,
      retryMs: 10,
    })

    expect(mockLoadDistDir).toHaveBeenCalledWith(projectDir)
    expect(result).toEqual({
      found: true,
      server: expect.objectContaining({
        url: new URL('http://127.0.0.1:3003'),
        distDir,
        loadedConfig: true,
      }),
    })
  })

  it('falls back to loadDistDirForDevServer when no pointer exists', async () => {
    const distDir = path.join('.custom-next', 'dev')
    writeLockfile(distDir, {
      pid: process.pid,
      port: 3004,
      appUrl: 'http://127.0.0.1:3004',
      startedAt: Date.now(),
    })
    mockLoadDistDir.mockResolvedValue({ distDir })

    const result = await discoverDevServer(projectDir, {
      pointerDir,
      timeoutMs: 100,
      retryMs: 10,
    })

    expect(mockLoadDistDir).toHaveBeenCalledWith(projectDir)
    expect(result).toEqual({
      found: true,
      server: expect.objectContaining({
        url: new URL('http://127.0.0.1:3004'),
        distDir,
        loadedConfig: true,
      }),
    })
  })

  it('returns found: false with lockfilePath when no dev server is running', async () => {
    const distDir = path.join('.next', 'dev')
    mockLoadDistDir.mockResolvedValue({ distDir })

    const result = await discoverDevServer(projectDir, {
      pointerDir,
      timeoutMs: 50,
      retryMs: 10,
    })

    expect(mockLoadDistDir).toHaveBeenCalledWith(projectDir)
    expect(result).toEqual({
      found: false,
      lockfilePath: path.join(projectDir, distDir, 'lock'),
      loadedConfig: true,
    })
  })
})
