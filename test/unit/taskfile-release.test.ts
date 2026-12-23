import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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

  it('serializes next#build after partial pruners in packages/next/turbo.json', () => {
    const turbo = JSON.parse(
      readFileSync(join(__dirname, '../../packages/next/turbo.json'), 'utf8')
    )
    expect(turbo.tasks.build.dependsOn).toContain('prune:code')
    expect(turbo.tasks.build.dependsOn).toContain('prune:devtools')
  })

  it('tolerates already-removed stale files and empty directories without ENOENT', () => {
    const nodeFs = require('node:fs') as typeof import('node:fs')
    const origUnlinkSync = nodeFs.unlinkSync
    const origRmdirSync = nodeFs.rmdirSync
    try {
      // Simulate another pruner deleting the same stale file and empty dir
      // immediately before our unlinkSync/rmdirSync executes.
      nodeFs.unlinkSync = ((target) => {
        origUnlinkSync(target)
        origUnlinkSync(target)
      }) as typeof origUnlinkSync
      nodeFs.rmdirSync = ((target) => {
        origRmdirSync(target)
        origRmdirSync(target)
      }) as typeof origRmdirSync
      pruneDist(['code'], root)
    } finally {
      nodeFs.unlinkSync = origUnlinkSync
      nodeFs.rmdirSync = origRmdirSync
    }

    expect(existsSync(join(root, 'dist/server/keep.js'))).toBe(true)
    expect(existsSync(join(root, 'dist/server/stale.js'))).toBe(false)
    expect(existsSync(join(root, 'dist/stale-dir'))).toBe(false)
  })
})
