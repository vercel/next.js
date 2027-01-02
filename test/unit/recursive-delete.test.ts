/* eslint-env jest */
import fs from 'fs-extra'
import * as nodeFs from 'node:fs'
import {
  recursiveDeleteSyncWithAsyncRetries,
  recursiveDeleteInBackground,
  BACKGROUND_DELETION_DIR,
  calcBackoffMs,
} from 'next/dist/lib/recursive-delete'
import { recursiveReadDir } from 'next/dist/lib/recursive-readdir'
import { recursiveCopy } from 'next/dist/lib/recursive-copy'
import { join } from 'path'

// Wrap the `node:fs` functions used for deletion, so tests can observe the
// calls and inject failures. They call through to the real implementation.
jest.mock('node:fs', () => {
  const actual = jest.requireActual('node:fs')
  return {
    ...actual,
    rmSync: jest.fn(actual.rmSync),
    unlinkSync: jest.fn(actual.unlinkSync),
    renameSync: jest.fn(actual.renameSync),
  }
})

// `fs.rmSync` is only used where it is implemented natively (Node.js 23+),
// and not on Windows.
const usesNativeRmSync =
  process.platform !== 'win32' &&
  Number(process.versions.node.split('.')[0]) >= 23

const readRelativePaths = async (dir: string) =>
  (await recursiveReadDir(dir)).map((p) => p.replaceAll('\\', '/')).sort()

const resolveDataDir = join(__dirname, 'isolated', '_resolvedata')
const testResolveDataDir = join(__dirname, 'isolated', 'test_resolvedata')
const testpreservefileDir = join(__dirname, 'isolated', 'preservefiles')

describe('recursiveDeleteSyncWithAsyncRetries', () => {
  if (process.platform === 'win32') {
    it('should skip on windows to avoid symlink issues', () => {})
    return
  }

  it('should work', async () => {
    expect.assertions(1)
    try {
      await recursiveCopy(resolveDataDir, testResolveDataDir)
      await fs.symlink('./aa', join(testResolveDataDir, 'symlink'))
      await recursiveDeleteSyncWithAsyncRetries(testResolveDataDir)
      const result = await recursiveReadDir(testResolveDataDir)
      expect(result.length).toBe(0)
    } finally {
      await recursiveDeleteSyncWithAsyncRetries(testResolveDataDir)
    }
  })

  it('should exclude', async () => {
    expect.assertions(2)
    try {
      await recursiveCopy(resolveDataDir, testpreservefileDir, {
        overwrite: true,
      })
      await recursiveDeleteSyncWithAsyncRetries(
        testpreservefileDir,
        new Set(['cache'])
      )

      const result = await recursiveReadDir(testpreservefileDir)
      expect(result).toEqual(['/cache/test.txt'])
    } finally {
      // Ensure test cleanup
      await recursiveDeleteSyncWithAsyncRetries(testpreservefileDir)

      const cleanupResult = await recursiveReadDir(testpreservefileDir)
      expect(cleanupResult.length).toBe(0)
    }
  })

  it('should exclude a nested path', async () => {
    expect.assertions(4)
    try {
      await recursiveCopy(resolveDataDir, testpreservefileDir, {
        overwrite: true,
      })
      await recursiveDeleteSyncWithAsyncRetries(
        testpreservefileDir,
        new Set([join('aa', 'cache.js')])
      )

      const result = await recursiveReadDir(testpreservefileDir)
      expect(result).toEqual(['/aa/cache.js'])
      expect(
        await fs.pathExists(join(testpreservefileDir, 'aa', 'cache.js'))
      ).toBe(true)
      expect(
        await fs.pathExists(join(testpreservefileDir, 'aa', 'index.js'))
      ).toBe(false)
    } finally {
      // Ensure test cleanup
      await recursiveDeleteSyncWithAsyncRetries(testpreservefileDir)

      const cleanupResult = await recursiveReadDir(testpreservefileDir)
      expect(cleanupResult.length).toBe(0)
    }
  })

  it('should only delete files older than maxAgeMs, and empty out dirs', async () => {
    const dir = join(__dirname, 'isolated', 'ttl')
    try {
      await fs.outputFile(join(dir, 'stale', 'old.js'), 'old')
      await fs.outputFile(join(dir, 'fresh', 'new.js'), 'new')
      await fs.outputFile(join(dir, 'mixed', 'old.js'), 'old')
      await fs.outputFile(join(dir, 'mixed', 'new.js'), 'new')
      await fs.outputFile(join(dir, 'future.js'), 'future')

      const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
      for (const p of ['stale/old.js', 'mixed/old.js']) {
        await fs.utimes(join(dir, p), weekAgo, weekAgo)
      }
      const twoHoursFromNow = new Date(Date.now() + 2 * 60 * 60 * 1000)
      await fs.utimes(join(dir, 'future.js'), twoHoursFromNow, twoHoursFromNow)

      await recursiveDeleteSyncWithAsyncRetries(dir, undefined, 60 * 60 * 1000)

      expect((await recursiveReadDir(dir)).sort()).toEqual([
        '/fresh/new.js',
        '/mixed/new.js',
      ])
      // `stale` held nothing but stale files, so the directory goes too
      expect(await fs.pathExists(join(dir, 'stale'))).toBe(false)
    } finally {
      await recursiveDeleteSyncWithAsyncRetries(dir)
    }
  })
})

describe('recursiveDeleteSyncWithAsyncRetries with removeWholeSubtrees', () => {
  // Creating symlinks needs extra privileges on Windows.
  const describeWithSymlinks =
    process.platform === 'win32' ? describe.skip : describe

  const root = join(__dirname, 'isolated', 'remove-whole-subtrees')
  const dir = join(root, 'dist')
  const outside = join(root, 'outside')
  const rmSync = jest.mocked(nodeFs.rmSync)
  const unlinkSync = jest.mocked(nodeFs.unlinkSync)
  const options = { removeWholeSubtrees: true }

  beforeEach(async () => {
    await fs.remove(root)
    resetFsMocks()
  })
  afterAll(async () => {
    await fs.remove(root)
  })

  describeWithSymlinks('with symlinks', () => {
    it('deletes everything, without following them', async () => {
      await fs.outputFile(join(outside, 'target.txt'), 'target')
      await fs.outputFile(join(outside, 'target-dir', 'file.txt'), 'target')
      await fs.outputFile(join(dir, 'server', 'app', 'page.js'), 'page')
      await fs.outputFile(join(dir, 'server', 'chunks', 'a.js'), 'a')
      await fs.outputFile(join(dir, 'BUILD_ID'), 'id')
      await fs.symlink(
        join(outside, 'target.txt'),
        join(dir, 'server', 'file-link')
      )
      await fs.symlink(
        join(outside, 'target-dir'),
        join(dir, 'server', 'app', 'dir-link')
      )
      await fs.symlink(join(outside, 'target-dir'), join(dir, 'top-dir-link'))

      await recursiveDeleteSyncWithAsyncRetries(
        dir,
        undefined,
        undefined,
        options
      )

      expect(await fs.readdir(dir)).toEqual([])
      expect(await readRelativePaths(outside)).toEqual([
        '/target-dir/file.txt',
        '/target.txt',
      ])
      if (usesNativeRmSync) {
        expect(rmSync).toHaveBeenCalledTimes(1)
        expect(rmSync).toHaveBeenCalledWith(join(dir, 'server'), {
          recursive: true,
          force: true,
        })
      } else {
        expect(rmSync).not.toHaveBeenCalled()
      }
    })
  })

  it('walks a subtree that fs.rmSync only deleted partially', async () => {
    await fs.outputFile(join(dir, 'server', 'a.js'), 'a')
    await fs.outputFile(join(dir, 'server', 'b.js'), 'b')
    await fs.outputFile(join(dir, 'server', 'nested', 'c.js'), 'c')
    // Like a concurrent deletion making `fs.rmSync` stop early but succeed.
    rmSync.mockImplementationOnce((p) => {
      jest.requireActual('node:fs').unlinkSync(join(String(p), 'a.js'))
    })

    await recursiveDeleteSyncWithAsyncRetries(
      dir,
      undefined,
      undefined,
      options
    )

    expect(await fs.readdir(dir)).toEqual([])
  })

  it('walks a subtree with retries when fs.rmSync fails', async () => {
    await fs.outputFile(join(dir, 'server', 'busy.js'), 'busy')
    await fs.outputFile(join(dir, 'server', 'nested', 'c.js'), 'c')
    const busyPath = join(dir, 'server', 'busy.js')
    const busy = () => Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
    rmSync.mockImplementation((p, opts) => {
      // Native `fs.rmSync` reports `EBUSY` as an unknown error without a code.
      if (String(p) === join(dir, 'server')) throw new Error('Unknown error')
      return jest.requireActual('node:fs').rmSync(p, opts)
    })
    let busyAttempts = 0
    unlinkSync.mockImplementation((p) => {
      if (p === busyPath && busyAttempts++ < 2) throw busy()
      return jest.requireActual('node:fs').unlinkSync(p)
    })

    try {
      await recursiveDeleteSyncWithAsyncRetries(
        dir,
        undefined,
        undefined,
        options
      )
      expect(await fs.readdir(dir)).toEqual([])
      expect(busyAttempts).toBe(3)
    } finally {
      resetFsMocks()
    }
  })

  it('keeps excluded paths, including ones nested in subdirectories', async () => {
    await fs.outputFile(join(dir, 'cache', 'turbopack', 'db'), 'cache')
    await fs.outputFile(join(dir, 'lock'), 'lock')
    await fs.outputFile(join(dir, 'a', 'b', 'keep.txt'), 'keep')
    await fs.outputFile(join(dir, 'a', 'b', 'drop.txt'), 'drop')
    await fs.outputFile(join(dir, 'a', 'b', 'c', 'drop.txt'), 'drop')
    await fs.outputFile(join(dir, 'a', 'drop', 'drop.txt'), 'drop')
    await fs.outputFile(join(dir, 'a', 'drop.txt'), 'drop')
    await fs.outputFile(join(dir, 'ab', 'drop.txt'), 'drop')
    await fs.outputFile(join(dir, 'server', 'drop.txt'), 'drop')

    await recursiveDeleteSyncWithAsyncRetries(
      dir,
      new Set(['cache', 'lock', join('a', 'b', 'keep.txt')]),
      undefined,
      options
    )

    expect(await readRelativePaths(dir)).toEqual([
      '/a/b/keep.txt',
      '/cache/turbopack/db',
      '/lock',
    ])
    if (usesNativeRmSync) {
      // Only subtrees without an excluded path are handed to `fs.rmSync`. A
      // sibling that merely shares a name prefix (`ab` vs `a`) still is.
      expect(rmSync.mock.calls.map(([p]) => p).sort()).toEqual(
        [
          join(dir, 'a', 'b', 'c'),
          join(dir, 'a', 'drop'),
          join(dir, 'ab'),
          join(dir, 'server'),
        ].sort()
      )
    }
  })

  it('still checks every file when maxAgeMs is set', async () => {
    await fs.outputFile(join(dir, 'mixed', 'old.js'), 'old')
    await fs.outputFile(join(dir, 'mixed', 'new.js'), 'new')
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
    await fs.utimes(join(dir, 'mixed', 'old.js'), weekAgo, weekAgo)

    await recursiveDeleteSyncWithAsyncRetries(
      dir,
      undefined,
      60 * 60 * 1000,
      options
    )

    expect(await readRelativePaths(dir)).toEqual(['/mixed/new.js'])
    expect(rmSync).not.toHaveBeenCalled()
  })

  it('resolves when the directory does not exist', async () => {
    await expect(
      recursiveDeleteSyncWithAsyncRetries(
        join(root, 'missing'),
        undefined,
        undefined,
        options
      )
    ).resolves.toBeUndefined()
  })

  it('finishes pending retries before rejecting with an error', async () => {
    await fs.outputFile(join(dir, 'busy.txt'), 'busy')
    await fs.outputFile(join(dir, 'locked', 'file.txt'), 'locked')

    const busyPath = join(dir, 'busy.txt')
    let busyAttempts = 0
    unlinkSync.mockImplementation((p) => {
      if (p === busyPath && busyAttempts++ < 2) {
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
      }
      return jest.requireActual('node:fs').unlinkSync(p)
    })
    const denied = Object.assign(new Error('EACCES'), { code: 'EACCES' })
    // A failing `fs.rmSync` falls back to walking the directory, which then
    // reports the error for the file it can't delete.
    const lockedFile = join(dir, 'locked', 'file.txt')
    rmSync.mockImplementation(() => {
      throw denied
    })
    const busyUnlink = unlinkSync.getMockImplementation()!
    unlinkSync.mockImplementation((p) => {
      if (p === lockedFile) throw denied
      return busyUnlink(p)
    })

    try {
      await expect(
        recursiveDeleteSyncWithAsyncRetries(dir, undefined, undefined, options)
      ).rejects.toBe(denied)
      // The busy file was retried until it was deleted before the promise
      // rejected, so nothing is still being deleted in the background.
      expect(busyAttempts).toBe(3)
      expect(await fs.pathExists(busyPath)).toBe(false)
    } finally {
      resetFsMocks()
    }
  })

  function resetFsMocks() {
    const actual = jest.requireActual('node:fs')
    unlinkSync.mockReset()
    unlinkSync.mockImplementation(actual.unlinkSync)
    rmSync.mockReset()
    rmSync.mockImplementation(actual.rmSync)
  }
})

describe('recursiveDeleteInBackground', () => {
  // Creating symlinks needs extra privileges on Windows.
  const describeWithSymlinks =
    process.platform === 'win32' ? describe.skip : describe

  const root = join(__dirname, 'isolated', 'delete-in-background')
  const dir = join(root, 'dist')
  const outside = join(root, 'outside')
  const stagingDir = join(dir, BACKGROUND_DELETION_DIR)
  const exclude = new Set(['cache', 'lock', join('a', 'b', 'keep.txt')])
  const renameSync = jest.mocked(nodeFs.renameSync)

  async function writeOldOutput() {
    await fs.outputFile(join(dir, 'cache', 'turbopack', 'db'), 'cache')
    await fs.outputFile(join(dir, 'lock'), 'lock')
    await fs.outputFile(join(dir, 'BUILD_ID'), 'id')
    await fs.outputFile(join(dir, 'server', 'app', 'page.js'), 'page')
    await fs.outputFile(join(dir, 'static', 'chunks', 'a.js'), 'a')
    await fs.outputFile(join(dir, 'a', 'b', 'keep.txt'), 'keep')
    await fs.outputFile(join(dir, 'a', 'b', 'drop.txt'), 'drop')
    await fs.outputFile(join(dir, 'a', 'drop.txt'), 'drop')
  }

  const keptPaths = ['/a/b/keep.txt', '/cache/turbopack/db', '/lock']

  beforeEach(async () => {
    await fs.remove(root)
    renameSync.mockReset()
    renameSync.mockImplementation(jest.requireActual('node:fs').renameSync)
  })
  afterAll(async () => {
    await fs.remove(root)
  })

  it('moves directories aside and deletes them in the background', async () => {
    await writeOldOutput()

    let finishBackground!: () => void
    const removeInBackground = jest.fn(
      () => new Promise<void>((resolve) => (finishBackground = resolve))
    )
    const deletion = await recursiveDeleteInBackground(
      dir,
      exclude,
      removeInBackground
    )

    // Only the moved directories are left to delete in the background.
    expect(removeInBackground).toHaveBeenCalledWith(stagingDir)
    const remaining = await readRelativePaths(dir)
    expect(
      remaining.filter((p) => !p.startsWith(`/${BACKGROUND_DELETION_DIR}/`))
    ).toEqual(keptPaths)
    expect(
      remaining.filter((p) => p.startsWith(`/${BACKGROUND_DELETION_DIR}/`))
    ).toEqual([
      expect.stringMatching(/\/server\/app\/page\.js$/),
      expect.stringMatching(/\/static\/chunks\/a\.js$/),
    ])

    finishBackground()
    expect(await deletion.wait()).toBeUndefined()
  })

  it('deletes the moved directories on a worker thread', async () => {
    await writeOldOutput()
    // Left over from an interrupted run.
    await fs.outputFile(join(stagingDir, 'old-batch', 'server', 'x.js'), 'x')

    const deletion = await recursiveDeleteInBackground(dir, exclude)
    expect(await deletion.wait()).toBeUndefined()

    expect(await readRelativePaths(dir)).toEqual(keptPaths)
    expect(await fs.pathExists(stagingDir)).toBe(false)
  })

  it('deletes directories in place when they cannot be moved', async () => {
    await writeOldOutput()
    renameSync.mockImplementation((from, to) => {
      if (String(from) === join(dir, 'server')) {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
      }
      return jest.requireActual('node:fs').renameSync(from, to)
    })
    const removeInBackground = jest.fn(async () => {})

    await recursiveDeleteInBackground(dir, exclude, removeInBackground)

    expect(await fs.pathExists(join(dir, 'server'))).toBe(false)
    expect(
      (await readRelativePaths(dir)).filter(
        (p) => !p.startsWith(`/${BACKGROUND_DELETION_DIR}/`)
      )
    ).toEqual(keptPaths)
  })

  it('replaces a file in place of the staging directory', async () => {
    await writeOldOutput()
    await fs.outputFile(stagingDir, 'not a directory')

    const deletion = await recursiveDeleteInBackground(dir, exclude)
    expect(await deletion.wait()).toBeUndefined()

    expect(await readRelativePaths(dir)).toEqual(keptPaths)
  })

  describeWithSymlinks('with symlinks', () => {
    it('removes a symlink in place of the staging directory without following it', async () => {
      await writeOldOutput()
      await fs.outputFile(join(outside, 'important.txt'), 'important')
      await fs.symlink(outside, stagingDir)
      const removeInBackground = jest.fn(async () => {})

      await recursiveDeleteInBackground(dir, exclude, removeInBackground)

      // The link was replaced by a real directory, and its target is intact.
      expect((await fs.lstat(stagingDir)).isDirectory()).toBe(true)
      expect(await readRelativePaths(outside)).toEqual(['/important.txt'])
      expect(removeInBackground).toHaveBeenCalledWith(stagingDir)
    })
  })

  it('resolves with the error when the background deletion fails', async () => {
    await writeOldOutput()
    const error = new Error('EACCES')

    const deletion = await recursiveDeleteInBackground(
      dir,
      exclude,
      async () => {
        throw error
      }
    )

    expect(await deletion.wait()).toBe(error)
    // The moved directories are left for the next run, which deletes them.
    expect(await fs.pathExists(stagingDir)).toBe(true)
    const next = await recursiveDeleteInBackground(dir, exclude)
    expect(await next.wait()).toBeUndefined()
    expect(await readRelativePaths(dir)).toEqual(keptPaths)
  })

  it('deletes in place when an excluded path is in the staging directory', async () => {
    await writeOldOutput()
    await fs.outputFile(join(stagingDir, 'keep.txt'), 'keep')
    const removeInBackground = jest.fn(async () => {})

    await recursiveDeleteInBackground(
      dir,
      new Set([...exclude, join(BACKGROUND_DELETION_DIR, 'keep.txt')]),
      removeInBackground
    )

    expect(removeInBackground).not.toHaveBeenCalled()
    expect(await readRelativePaths(dir)).toEqual(
      [...keptPaths, `/${BACKGROUND_DELETION_DIR}/keep.txt`].sort()
    )
  })

  it('resolves when the directory does not exist', async () => {
    const deletion = await recursiveDeleteInBackground(join(root, 'missing'))
    expect(await deletion.wait()).toBeUndefined()
  })
})

describe('calcBackoffMs', () => {
  it('returns expected values', () => {
    let backoffValuesMs = Array.from({ length: 6 }, (_, attempt) =>
      calcBackoffMs(attempt)
    )
    expect(backoffValuesMs).toEqual([8, 16, 32, 64, 64, 64])
  })
})
