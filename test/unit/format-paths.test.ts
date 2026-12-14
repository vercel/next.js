import { execFileSync, spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const script = join(__dirname, '../../scripts/format.mjs')

describe('formatter path selection', () => {
  let cwd: string

  function write(file: string, content: string) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true })
    writeFileSync(join(cwd, file), content)
  }

  function format(mode: '--check' | '--write', ...paths: string[]) {
    return spawnSync(process.execPath, [script, mode, ...paths], {
      cwd,
      encoding: 'utf8',
    })
  }

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'next-format-'))
    execFileSync('git', ['init', '-q'], { cwd })
  })

  afterEach(() => rmSync(cwd, { recursive: true, force: true }))

  it('checks and fixes matching fallback files without writing excluded files', () => {
    write(
      '.oxfmtrc.jsonc',
      JSON.stringify({ ignorePatterns: ['/src/index.ts', '/src/skip.ts'] })
    )
    write('src/clean.ts', 'const clean = true;\n')
    write('src/index.ts', 'const value=1')
    write('src/skip.ts', 'const skip=2')

    const paths = ['src/*.ts', '!src/skip.ts']
    expect(format('--check', ...paths).status).toBe(1)
    expect(format('--write', ...paths).status).toBe(0)
    expect(readFileSync(join(cwd, 'src/index.ts'), 'utf8')).toBe(
      'const value = 1;\n'
    )
    expect(readFileSync(join(cwd, 'src/skip.ts'), 'utf8')).toBe('const skip=2')
    // A glob that matches only fallback files is still a successful match.
    expect(format('--check', 'src/inde?.ts').status).toBe(0)
  })

  it('normalizes relative and absolute exclusions for both formatters', () => {
    write(
      '.oxfmtrc.jsonc',
      JSON.stringify({ ignorePatterns: ['/src/index.ts'] })
    )
    write('src/index.ts', 'const value=1')
    write('src/other.ts', 'const other=2')
    const files = ['src/index.ts', 'src/other.ts']
    const relative = ['!./src/index.ts', '!./src/other.ts']
    const absolute = files.map((file) => '!' + join(cwd, file))
    for (const exclude of [relative, absolute]) {
      expect(format('--check', ...files, ...exclude).status).toBe(0)
      expect(format('--write', ...files, ...exclude).status).toBe(0)
      expect(readFileSync(join(cwd, files[0]), 'utf8')).toBe('const value=1')
      expect(readFileSync(join(cwd, files[1]), 'utf8')).toBe('const other=2')
    }
  })

  it('treats an existing dynamic route as a literal, not a character class', () => {
    write(
      '.oxfmtrc.jsonc',
      JSON.stringify({ ignorePatterns: ['/src/\\[id\\].ts', '/src/i.ts'] })
    )
    write('src/[id].ts', 'const value=1')
    write('src/i.ts', 'const other=2')

    expect(format('--write', 'src/[id].ts', '!./src/[id].ts').status).toBe(0)
    expect(readFileSync(join(cwd, 'src/[id].ts'), 'utf8')).toBe('const value=1')
    expect(format('--write', 'src/[id].ts').status).toBe(0)
    expect(readFileSync(join(cwd, 'src/[id].ts'), 'utf8')).toBe(
      'const value = 1;\n'
    )
    expect(readFileSync(join(cwd, 'src/i.ts'), 'utf8')).toBe('const other=2')
  })

  it('includes tracked tsconfigs hidden by a nested gitignore in glob checks and fixes', () => {
    const file = 'test/e2e/app/tsconfig.json'
    const other = 'test/e2e/other/tsconfig.json'
    write('.oxfmtrc.jsonc', '{"ignorePatterns":[]}')
    write('test/.gitignore', 'e2e/**/tsconfig.json\n')
    write(file, '{"strict":true}')
    write(other, '{}')
    execFileSync('git', ['add', '-f', file, other], { cwd })

    const pattern = 'test/e2e/a*/tsconfig.json'
    expect(format('--check', pattern).status).toBe(1)
    expect(format('--write', pattern).status).toBe(0)
    expect(readFileSync(join(cwd, file), 'utf8')).toBe('{ "strict": true }\n')
    expect(readFileSync(join(cwd, other), 'utf8')).toBe('{}')
  })
})
