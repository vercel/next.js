import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const { pruneDist } = require('../../packages/next/taskfile-release')

function write(root: string, rel: string, content = '') {
  const full = join(root, rel)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
}

describe('packages/next/taskfile-release pruneDist', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'next-prune-dist-'))
    write(root, '.next-build/code.json', JSON.stringify(['server/keep.js']))
    write(root, '.next-build/docs.json', JSON.stringify(['index.md']))
    write(root, '.next-build/devtools.json', JSON.stringify(['bundle.js']))

    write(root, 'dist/server/keep.js')
    write(root, 'dist/server/stale.js')
    write(root, 'dist/stale-dir/old.d.ts')
    write(root, 'dist/compiled/stale-compiled.js')
    write(root, 'dist/docs/index.md')
    write(root, 'dist/docs/stale-doc.md')
    write(root, 'dist/compiled/next-devtools/bundle.js')
    write(root, 'dist/compiled/next-devtools/stale-devtools.js')
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('prunes stale code files and empty dirs while leaving docs and devtools untouched', () => {
    pruneDist(['code'], root)

    expect(existsSync(join(root, 'dist/server/keep.js'))).toBe(true)
    expect(existsSync(join(root, 'dist/server/stale.js'))).toBe(false)
    expect(existsSync(join(root, 'dist/stale-dir'))).toBe(false)
    expect(existsSync(join(root, 'dist/compiled/stale-compiled.js'))).toBe(
      false
    )
    // Docs and devtools are owned by separate producers and preserved.
    expect(existsSync(join(root, 'dist/docs/index.md'))).toBe(true)
    expect(existsSync(join(root, 'dist/docs/stale-doc.md'))).toBe(true)
    expect(
      existsSync(join(root, 'dist/compiled/next-devtools/bundle.js'))
    ).toBe(true)
    expect(
      existsSync(join(root, 'dist/compiled/next-devtools/stale-devtools.js'))
    ).toBe(true)
  })

  it('prunes stale devtools files without touching code or docs', () => {
    pruneDist(['devtools'], root)

    expect(
      existsSync(join(root, 'dist/compiled/next-devtools/bundle.js'))
    ).toBe(true)
    expect(
      existsSync(join(root, 'dist/compiled/next-devtools/stale-devtools.js'))
    ).toBe(false)
    expect(existsSync(join(root, 'dist/server/stale.js'))).toBe(true)
    expect(existsSync(join(root, 'dist/docs/stale-doc.md'))).toBe(true)
  })

  it('prunes all three subtrees by default for full next#build', () => {
    pruneDist(undefined, root)

    expect(existsSync(join(root, 'dist/server/keep.js'))).toBe(true)
    expect(existsSync(join(root, 'dist/docs/index.md'))).toBe(true)
    expect(
      existsSync(join(root, 'dist/compiled/next-devtools/bundle.js'))
    ).toBe(true)
    expect(existsSync(join(root, 'dist/server/stale.js'))).toBe(false)
    expect(existsSync(join(root, 'dist/stale-dir'))).toBe(false)
    expect(existsSync(join(root, 'dist/docs/stale-doc.md'))).toBe(false)
    expect(
      existsSync(join(root, 'dist/compiled/next-devtools/stale-devtools.js'))
    ).toBe(false)
  })

  it('rejects unknown prune targets', () => {
    expect(() => pruneDist(['unknown'], root)).toThrow(
      /Unknown next build prune target/
    )
  })
})
