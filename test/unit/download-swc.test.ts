import fs from 'fs'
import os from 'os'
import path from 'path'
// Load the source module (not dist) so the test always runs the current code.
// It is required rather than imported because the root tsconfig lacks the
// `next/dist/compiled/tar` types that the module depends on.
const { downloadWasmSwc } =
  require('../../packages/next/src/lib/download-swc') as {
    downloadWasmSwc: (version: string, wasmDirectory: string) => Promise<void>
  }

const { c } = require('next/dist/compiled/tar') as {
  c: (
    options: { sync: true; gzip: true; cwd: string; file: string },
    files: string[]
  ) => void
}

jest.mock('../../packages/next/src/build/output/log', () => ({
  info: jest.fn(),
  error: jest.fn(),
}))

describe('downloadWasmSwc', () => {
  let tmpDir: string
  let originalSwcPath: string | undefined

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'download-swc-'))
    originalSwcPath = process.env['NEXT_SWC_PATH']
  })

  afterEach(async () => {
    if (originalSwcPath === undefined) {
      delete process.env['NEXT_SWC_PATH']
    } else {
      process.env['NEXT_SWC_PATH'] = originalSwcPath
    }
    await fs.promises.rm(tmpDir, { recursive: true, force: true })
  })

  // Fills the cache with a real tarball for `version` (so no download
  // happens) plus `extraCount` empty tarballs of older versions.
  async function setupCache(version: string, extraCount: number) {
    const cacheDirectory = path.join(tmpDir, 'cache')
    await fs.promises.mkdir(cacheDirectory, { recursive: true })
    process.env['NEXT_SWC_PATH'] = cacheDirectory

    const pkgDir = path.join(tmpDir, 'pkg')
    await fs.promises.mkdir(path.join(pkgDir, 'package'), { recursive: true })
    await fs.promises.writeFile(
      path.join(pkgDir, 'package', 'index.js'),
      'module.exports = {}'
    )
    c(
      {
        sync: true,
        gzip: true,
        cwd: pkgDir,
        file: path.join(cacheDirectory, `swc-wasm-nodejs-${version}.tgz`),
      },
      ['package']
    )

    for (let i = 0; i < extraCount; i++) {
      await fs.promises.writeFile(
        path.join(cacheDirectory, `swc-wasm-nodejs-15.0.0${i}.tgz`),
        ''
      )
    }
    return cacheDirectory
  }

  it('prunes the cache down to the maximum number of versions', async () => {
    const cacheDirectory = await setupCache('15.0.10', 10)

    await downloadWasmSwc('15.0.10', path.join(tmpDir, 'wasm'))

    expect(
      fs.existsSync(
        path.join(tmpDir, 'wasm', '@next/swc-wasm-nodejs', 'index.js')
      )
    ).toBe(true)
    const remaining = await fs.promises.readdir(cacheDirectory)
    expect(remaining).toHaveLength(8)
    // The three oldest versions are pruned and the newest one is kept.
    expect(remaining).not.toContain('swc-wasm-nodejs-15.0.00.tgz')
    expect(remaining).not.toContain('swc-wasm-nodejs-15.0.01.tgz')
    expect(remaining).not.toContain('swc-wasm-nodejs-15.0.02.tgz')
    expect(remaining).toContain('swc-wasm-nodejs-15.0.10.tgz')
  })

  it('keeps the cache untouched at the maximum number of versions', async () => {
    const cacheDirectory = await setupCache('15.0.10', 7)

    await downloadWasmSwc('15.0.10', path.join(tmpDir, 'wasm'))

    expect(await fs.promises.readdir(cacheDirectory)).toHaveLength(8)
  })
})
