import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { linkLocalFileDependencies } from '../lib/next-modes/link-local-file-deps'

describe('linkLocalFileDependencies', () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'next-link-file-deps-'))
  })

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true })
  })

  it('copies unscoped and scoped local file: directory dependencies into node_modules', async () => {
    await fs.mkdir(path.join(tempDir, 'legacy-cjs-consumer'), {
      recursive: true,
    })
    await fs.writeFile(
      path.join(tempDir, 'legacy-cjs-consumer', 'package.json'),
      JSON.stringify({ name: 'legacy-cjs-consumer', main: 'index.js' })
    )
    await fs.mkdir(path.join(tempDir, 'packages', 'scoped-pkg'), {
      recursive: true,
    })
    await fs.writeFile(
      path.join(tempDir, 'packages', 'scoped-pkg', 'package.json'),
      JSON.stringify({ name: '@acme/scoped-pkg', main: 'index.js' })
    )

    await linkLocalFileDependencies(tempDir, {
      'legacy-cjs-consumer': 'file:./legacy-cjs-consumer',
      '@acme/scoped-pkg': 'file:./packages/scoped-pkg',
      react: '19.0.0',
    })

    const unscopedDest = path.join(
      tempDir,
      'node_modules',
      'legacy-cjs-consumer'
    )
    expect((await fs.lstat(unscopedDest)).isSymbolicLink()).toBe(false)
    expect(await fs.realpath(unscopedDest)).toBe(
      path.join(
        await fs.realpath(tempDir),
        'node_modules',
        'legacy-cjs-consumer'
      )
    )
    const unscopedPkg = JSON.parse(
      await fs.readFile(path.join(unscopedDest, 'package.json'), 'utf8')
    )
    expect(unscopedPkg.name).toBe('legacy-cjs-consumer')

    const scopedDest = path.join(tempDir, 'node_modules', '@acme', 'scoped-pkg')
    expect((await fs.lstat(scopedDest)).isSymbolicLink()).toBe(false)
    expect(await fs.realpath(scopedDest)).toBe(
      path.join(
        await fs.realpath(tempDir),
        'node_modules',
        '@acme',
        'scoped-pkg'
      )
    )
    const scopedPkg = JSON.parse(
      await fs.readFile(path.join(scopedDest, 'package.json'), 'utf8')
    )
    expect(scopedPkg.name).toBe('@acme/scoped-pkg')
  })

  it('skips tarballs, missing paths, escaping paths, and existing entries', async () => {
    await fs.writeFile(path.join(tempDir, 'pkg.tgz'), 'tarball')
    await fs.mkdir(path.join(tempDir, 'existing-dir'), { recursive: true })
    await fs.mkdir(path.join(tempDir, 'node_modules', 'existing-pkg'), {
      recursive: true,
    })
    await fs.writeFile(
      path.join(tempDir, 'node_modules', 'existing-pkg', 'marker.txt'),
      'keep'
    )

    await linkLocalFileDependencies(tempDir, {
      'tarball-pkg': 'file:./pkg.tgz',
      'missing-pkg': 'file:./does-not-exist',
      '../escape-name': 'file:./existing-dir',
      'escape-target': 'file:../outside',
      'existing-pkg': 'file:./existing-dir',
    })

    await expect(
      fs.lstat(path.join(tempDir, 'node_modules', 'tarball-pkg'))
    ).rejects.toThrow()
    await expect(
      fs.lstat(path.join(tempDir, 'node_modules', 'missing-pkg'))
    ).rejects.toThrow()
    await expect(
      fs.lstat(path.join(tempDir, 'node_modules', 'escape-target'))
    ).rejects.toThrow()
    expect(
      await fs.readFile(
        path.join(tempDir, 'node_modules', 'existing-pkg', 'marker.txt'),
        'utf8'
      )
    ).toBe('keep')
  })
})
