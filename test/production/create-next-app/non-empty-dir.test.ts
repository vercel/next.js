import execa from 'execa'
import { existsSync } from 'fs'
import { mkdir, readFile, symlink, writeFile } from 'fs/promises'
import { join } from 'path'
import stripAnsi from 'strip-ansi'
import {
  createNextApp,
  resolveNextTgzFilename,
  run,
  tryNextDev,
  useTempDir,
} from './utils'

// The first test runs a real `npm install` followed by `next build` and
// `next start`, which can exceed Jest's default timeout on a cold npm cache.
jest.setTimeout(180_000)

const baseFlags = [
  '--no-tailwind',
  '--no-react-compiler',
  '--no-agents-md',
  ...(process.env.NEXT_RSPACK ? ['--rspack'] : []),
]

// Valid code: kept entries become part of the project and are type-checked.
const SCRATCH_SOURCE = 'export const value: string = "@/scratch"\n'

async function createScratchEntries(app: string) {
  await mkdir(join(app, 'tmp'), { recursive: true })
  await writeFile(join(app, 'tmp', 'scratch.ts'), SCRATCH_SOURCE)
  await writeFile(join(app, 'notes.md'), '# notes\n')
}

describe('create-next-app in a non-empty directory', () => {
  let nextTgzFilename: string

  beforeAll(() => {
    nextTgzFilename = resolveNextTgzFilename()
  })

  it('keeps unrelated entries as part of the project', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'unrelated-entries'
      const app = join(cwd, projectName)
      await createScratchEntries(app)

      const { exitCode } = await run(
        [
          projectName,
          '--ts',
          '--app',
          '--eslint',
          '--no-src-dir',
          '--no-import-alias',
          '--use-npm',
          ...baseFlags,
        ],
        nextTgzFilename,
        { cwd }
      )
      expect(exitCode).toBe(0)

      expect(await readFile(join(app, 'tmp', 'scratch.ts'), 'utf8')).toBe(
        SCRATCH_SOURCE
      )
      expect(await readFile(join(app, 'notes.md'), 'utf8')).toBe('# notes\n')

      // The generated configs are the plain template's: nothing is excluded.
      const tsconfig = JSON.parse(
        await readFile(join(app, 'tsconfig.json'), 'utf8')
      )
      expect(tsconfig.exclude).toEqual(['node_modules'])

      const gitignore = await readFile(join(app, '.gitignore'), 'utf8')
      expect(gitignore).not.toMatch(/tmp|notes/)

      const tscConfig = await execa(
        'node',
        ['node_modules/typescript/bin/tsc', '--showConfig'],
        { cwd: app }
      )
      const files: string[] = JSON.parse(tscConfig.stdout).files
      expect(files).toContain('./app/page.tsx')
      expect(files).toContain('./tmp/scratch.ts')

      const eslint = ['node_modules/eslint/bin/eslint.js', '--print-config']
      const linted = await execa('node', [...eslint, 'tmp/scratch.ts'], {
        cwd: app,
      })
      expect(JSON.parse(linted.stdout).rules).toBeDefined()

      if (existsSync(join(app, '.git'))) {
        const { stdout } = await execa('git', ['ls-files'], { cwd: app })
        expect(stdout).toContain('app/page.tsx')
        expect(stdout).toContain('tmp/scratch.ts')
        expect(stdout).toContain('notes.md')
      }

      // `next build` type-checks the project, including the kept file.
      await tryNextDev({ cwd, projectName })
    })
  })

  it('leaves unrelated entries untouched with --src-dir and a custom import alias', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'unrelated-entries-src'
      const app = join(cwd, projectName)
      await createScratchEntries(app)

      const { exitCode } = await run(
        [
          projectName,
          '--js',
          '--app',
          '--eslint',
          '--src-dir',
          '--import-alias',
          '~/*',
          '--skip-install',
          '--disable-git',
          ...baseFlags,
        ],
        nextTgzFilename,
        { cwd }
      )
      expect(exitCode).toBe(0)
      expect(existsSync(join(app, 'src', 'app', 'page.js'))).toBe(true)
      expect(await readFile(join(app, 'tmp', 'scratch.ts'), 'utf8')).toBe(
        SCRATCH_SOURCE
      )

      const jsconfig = JSON.parse(
        await readFile(join(app, 'jsconfig.json'), 'utf8')
      )
      expect(jsconfig.exclude).toBeUndefined()
      expect(
        await readFile(join(app, 'eslint.config.mjs'), 'utf8')
      ).not.toContain('tmp')
    })
  })

  it('refuses and lists only the entries that conflict with the template', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'conflicting-entries'
      const app = join(cwd, projectName)
      await createScratchEntries(app)
      await mkdir(join(app, 'app'))
      await writeFile(join(app, 'package.json'), '{}')

      const res = await run(
        [
          projectName,
          '--ts',
          '--app',
          '--no-src-dir',
          '--no-linter',
          '--skip-install',
          '--disable-git',
          ...baseFlags,
        ],
        nextTgzFilename,
        { cwd, reject: false }
      )
      expect(res.exitCode).toBe(1)
      expect(res.stdout).toMatch(/contains files that could conflict/)
      expect(res.stdout).toMatch(/^\s+app\/$/m)
      expect(res.stdout).toMatch(/^\s+package\.json$/m)
      expect(res.stdout).not.toMatch(/^\s+tmp\/?$/m)
      expect(res.stdout).not.toMatch(/^\s+notes\.md$/m)
      expect(res.stdout).toMatch(/move or remove the entries listed above/)
      // Nothing was written.
      expect(existsSync(join(app, 'tsconfig.json'))).toBe(false)
    })
  })

  // `src/` is always a conflict: without `--src-dir`, Next.js would still pick
  // up routes and special files from it. Its contents are never inspected.
  it.each([{ srcDir: true }, { srcDir: false }])(
    'treats an existing src/ as a conflict (--src-dir: $srcDir)',
    async ({ srcDir }) => {
      await useTempDir(async (cwd) => {
        const projectName = 'existing-src'
        const app = join(cwd, projectName)
        await mkdir(join(app, 'src'), { recursive: true })
        await writeFile(join(app, 'src', 'util.ts'), SCRATCH_SOURCE)

        const res = await run(
          [
            projectName,
            '--ts',
            '--app',
            srcDir ? '--src-dir' : '--no-src-dir',
            '--no-linter',
            '--no-import-alias',
            '--skip-install',
            '--disable-git',
            ...baseFlags,
          ],
          nextTgzFilename,
          { cwd, reject: false }
        )
        expect(res.exitCode).toBe(1)
        expect(res.stdout).toMatch(/^\s+src\/$/m)
        expect(existsSync(join(app, 'package.json'))).toBe(false)
      })
    }
  )

  // Windows needs extra privileges to create symlinks.
  if (process.platform !== 'win32') {
    it('refuses a src symlink by name without following it', async () => {
      await useTempDir(async (cwd) => {
        const projectName = 'src-symlink'
        const app = join(cwd, projectName)
        await mkdir(app, { recursive: true })
        await symlink(join(cwd, 'does-not-exist'), join(app, 'src'))

        const res = await run(
          [
            projectName,
            '--ts',
            '--app',
            '--no-src-dir',
            '--no-linter',
            '--no-import-alias',
            '--skip-install',
            '--disable-git',
            ...baseFlags,
          ],
          nextTgzFilename,
          { cwd, reject: false }
        )
        expect(res.exitCode).toBe(1)
        expect(res.stdout).toMatch(/^\s+src\/?$/m)
        expect(existsSync(join(app, 'package.json'))).toBe(false)
      })
    })
  }

  // Next.js finds `app`, `pages` and special files such as `instrumentation`
  // in `src` independently of the generated root router, so they must not be
  // preserved like scratch files.
  it.each([
    { entry: 'pages/', routerFlag: '--app' },
    { entry: 'app/', routerFlag: '--no-app' },
    { entry: 'middleware.ts', routerFlag: '--app' },
    { entry: 'proxy.ts', routerFlag: '--app' },
    { entry: 'instrumentation.ts', routerFlag: '--app' },
    { entry: 'instrumentation-client.ts', routerFlag: '--app' },
    { entry: 'mdx-components.tsx', routerFlag: '--app' },
  ])(
    'refuses src/$entry with $routerFlag --no-src-dir',
    async ({ entry, routerFlag }) => {
      await useTempDir(async (cwd) => {
        const projectName = 'src-router-conflict'
        const app = join(cwd, projectName)
        await mkdir(join(app, 'src'), { recursive: true })
        if (entry.endsWith('/')) await mkdir(join(app, 'src', entry))
        else await writeFile(join(app, 'src', entry), '')

        const res = await run(
          [
            projectName,
            '--ts',
            routerFlag,
            '--no-src-dir',
            '--no-linter',
            '--no-import-alias',
            '--skip-install',
            '--disable-git',
            ...baseFlags,
          ],
          nextTgzFilename,
          { cwd, reject: false }
        )
        expect(res.exitCode).toBe(1)
        expect(res.stdout).toMatch(/^\s+src\/$/m)
        expect(existsSync(join(app, 'package.json'))).toBe(false)
      })
    }
  )

  it.each([
    {
      title: 'root pages/ with --app',
      entries: ['pages/'],
      flags: ['--ts', '--app', '--no-src-dir', '--no-linter'],
      listed: 'pages/',
    },
    {
      title: 'root pages/ with --app --src-dir',
      entries: ['pages/'],
      flags: ['--ts', '--app', '--src-dir', '--no-linter'],
      listed: 'pages/',
    },
    {
      title: 'next.config.js with a TypeScript template',
      entries: ['next.config.js'],
      flags: ['--ts', '--app', '--no-src-dir', '--no-linter'],
      listed: 'next.config.js',
    },
    {
      title: 'biome.json with --biome',
      entries: ['biome.json'],
      flags: ['--ts', '--app', '--no-src-dir', '--biome'],
      listed: 'biome.json',
    },
    {
      title: 'a foreign lockfile',
      entries: ['yarn.lock'],
      flags: ['--ts', '--app', '--no-src-dir', '--no-linter'],
      listed: 'yarn.lock',
    },
    {
      title: 'AGENTS.md with --agents-md',
      entries: ['AGENTS.md'],
      flags: ['--ts', '--app', '--no-src-dir', '--no-linter', '--agents-md'],
      listed: 'AGENTS.md',
    },
    {
      title: 'public/ with --empty',
      entries: ['public/'],
      flags: ['--ts', '--app', '--no-src-dir', '--no-linter', '--empty'],
      listed: 'public/',
    },
  ])('refuses $title', async ({ entries, flags, listed }) => {
    await useTempDir(async (cwd) => {
      const projectName = 'selection-conflict'
      const app = join(cwd, projectName)
      await mkdir(join(app, 'tmp'), { recursive: true })
      for (const entry of entries) {
        if (entry.endsWith('/')) await mkdir(join(app, entry))
        else await writeFile(join(app, entry), '')
      }

      const res = await run(
        [
          projectName,
          ...flags,
          '--no-import-alias',
          '--skip-install',
          '--disable-git',
          // `baseFlags` passes --no-agents-md; a later --agents-md wins.
          ...baseFlags.filter(
            (flag) =>
              !(flag === '--no-agents-md' && flags.includes('--agents-md'))
          ),
        ],
        nextTgzFilename,
        { cwd, reject: false }
      )
      expect(res.exitCode).toBe(1)
      expect(res.stdout).toContain(`  ${listed}\n`)
      expect(res.stdout).not.toMatch(/^\s+tmp\/$/m)
    })
  })

  it('preserves AGENTS.md without --agents-md', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'agents-md-preserved'
      const app = join(cwd, projectName)
      await mkdir(app)
      await writeFile(join(app, 'AGENTS.md'), '# mine\n')

      const { exitCode } = await run(
        [
          projectName,
          '--ts',
          '--app',
          '--no-src-dir',
          '--no-linter',
          '--no-import-alias',
          '--skip-install',
          '--disable-git',
          ...baseFlags,
        ],
        nextTgzFilename,
        { cwd }
      )
      expect(exitCode).toBe(0)
      expect(await readFile(join(app, 'AGENTS.md'), 'utf8')).toBe('# mine\n')
    })
  })

  it('copies --src-dir files directly and leaves preserved bytes alone', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'src-dir-bytes'
      const app = join(cwd, projectName)
      const binary = Buffer.from([0, 0xff, 0x40, 0x2f, 0x00, 0x40, 0x2f, 0xfe])
      await mkdir(join(app, 'scratch'), { recursive: true })
      await writeFile(join(app, 'scratch', 'blob.bin'), binary)
      await writeFile(join(app, 'scratch', 'alias.ts'), 'import "@/x"\n')
      // With --src-dir the template writes `src/styles`, so a root `styles/`
      // is unrelated and must stay where it is.
      await mkdir(join(app, 'styles'))
      await writeFile(join(app, 'styles', 'keep.txt'), 'keep\n')

      const { exitCode } = await run(
        [
          projectName,
          '--ts',
          '--no-app',
          '--eslint',
          '--src-dir',
          '--import-alias',
          '~/*',
          '--skip-install',
          '--disable-git',
          ...baseFlags,
        ],
        nextTgzFilename,
        { cwd }
      )
      expect(exitCode).toBe(0)
      expect(existsSync(join(app, 'pages'))).toBe(false)
      expect(existsSync(join(app, 'src', 'pages', 'index.tsx'))).toBe(true)
      expect(existsSync(join(app, 'src', 'styles', 'globals.css'))).toBe(true)
      expect(existsSync(join(app, 'src', 'styles', 'keep.txt'))).toBe(false)
      expect(await readFile(join(app, 'styles', 'keep.txt'), 'utf8')).toBe(
        'keep\n'
      )
      expect(
        (await readFile(join(app, 'scratch', 'blob.bin'))).equals(binary)
      ).toBe(true)
      expect(await readFile(join(app, 'scratch', 'alias.ts'), 'utf8')).toBe(
        'import "@/x"\n'
      )
    })
  })

  it.each([
    '[draft] (old)! $& $1 $`',
    // Windows can't create these names.
    ...(process.platform === 'win32'
      ? []
      : ['notes*', 'back\\slash', 'new\nline']),
  ])('keeps an entry named %j', async (entryName) => {
    await useTempDir(async (cwd) => {
      const projectName = 'special-names'
      const app = join(cwd, projectName)
      await mkdir(join(app, entryName), { recursive: true })
      await writeFile(join(app, entryName, 'scratch.ts'), SCRATCH_SOURCE)

      const { exitCode } = await run(
        [
          projectName,
          '--ts',
          '--app',
          '--eslint',
          '--no-src-dir',
          '--no-import-alias',
          '--skip-install',
          '--disable-git',
          ...baseFlags,
        ],
        nextTgzFilename,
        { cwd }
      )
      expect(exitCode).toBe(0)
      expect(await readFile(join(app, entryName, 'scratch.ts'), 'utf8')).toBe(
        SCRATCH_SOURCE
      )
      expect(
        JSON.parse(await readFile(join(app, 'tsconfig.json'), 'utf8')).exclude
      ).toEqual(['node_modules'])
    })
  })

  // Package managers and Next.js load these automatically and they can run
  // code (e.g. `yarnPath`, `.pnpmfile.cjs`, `NODE_OPTIONS`), so they must not
  // be preserved like scratch files.
  it.each([
    '.npmrc',
    '.yarnrc',
    '.yarnrc.yml',
    '.pnp.cjs',
    '.pnpmfile.cjs',
    'bunfig.toml',
    '.env',
    '.env.local',
  ])('refuses auto-loaded config %s', async (entryName) => {
    await useTempDir(async (cwd) => {
      const projectName = 'auto-loaded-config'
      const app = join(cwd, projectName)
      await mkdir(join(app, 'tmp'), { recursive: true })
      await writeFile(join(app, entryName), '')

      const res = await run(
        [
          projectName,
          '--ts',
          '--app',
          '--no-src-dir',
          '--no-linter',
          '--no-import-alias',
          '--skip-install',
          '--disable-git',
          ...baseFlags,
        ],
        nextTgzFilename,
        { cwd, reject: false }
      )
      expect(res.exitCode).toBe(1)
      expect(res.stdout).toContain(`  ${entryName}\n`)
      expect(res.stdout).not.toMatch(/^\s+tmp\/$/m)
      expect(existsSync(join(app, 'package.json'))).toBe(false)
    })
  })

  it('never runs a yarnPath script from the target directory', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'yarn-path'
      const app = join(cwd, projectName)
      const marker = join(cwd, 'yarn-path-ran')
      await mkdir(join(app, 'tmp'), { recursive: true })
      await writeFile(
        join(app, 'tmp', 'yarn.cjs'),
        `require('fs').writeFileSync(${JSON.stringify(marker)}, '')\n`
      )
      await writeFile(join(app, '.yarnrc.yml'), 'yarnPath: ./tmp/yarn.cjs\n')
      await writeFile(join(app, '.yarnrc'), 'yarn-path "./tmp/yarn.cjs"\n')

      const res = await run(
        [
          projectName,
          '--ts',
          '--app',
          '--no-src-dir',
          '--no-linter',
          '--no-import-alias',
          '--use-yarn',
          '--skip-install',
          '--disable-git',
          ...baseFlags,
        ],
        nextTgzFilename,
        { cwd, reject: false }
      )
      expect(res.exitCode).toBe(1)
      expect(res.stdout).toContain('  .yarnrc.yml\n')
      expect(existsSync(marker)).toBe(false)
    })
  })

  it('keeps refusing unrelated entries for --example', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'example-unrelated'
      const app = join(cwd, projectName)
      await createScratchEntries(app)

      const res = await run(
        [projectName, '--example', 'basic-css', '--skip-install'],
        nextTgzFilename,
        { cwd, reject: false }
      )
      expect(res.exitCode).toBe(1)
      expect(res.stdout).toMatch(/contains files that could conflict/)
      expect(res.stdout).toMatch(/^\s+tmp\/$/m)
    })
  })

  // stdin is piped instead of inherited on windows
  if (process.platform !== 'win32') {
    it('does not fall back to the default template over a partial example download', async () => {
      await useTempDir(async (cwd) => {
        const projectName = 'partial-download'
        const app = join(cwd, projectName)
        const res = await run(
          [
            projectName,
            '--ts',
            '--app',
            '--no-linter',
            '--example',
            '__internal-testing-partial-download',
            '--skip-install',
            '--disable-git',
            ...baseFlags,
          ],
          nextTgzFilename,
          {
            cwd,
            input: '\n', // 'Yes' to the default-template fallback
            stdio: 'pipe',
            reject: false,
          }
        )
        expect(res.exitCode).toBe(1)
        expect(res.stdout).toMatch(/contains files that could conflict/)
        expect(res.stdout).toMatch(/^\s+components\/$/m)
        expect(existsSync(join(app, 'package.json'))).toBe(false)
      })
    })
  }

  const RECOMMENDED_PROMPT =
    'Would you like to use the recommended Next.js defaults?'

  // Runs the interactive flow (no flags, CI env cleared) and stops it at the
  // first option prompt, if it gets there.
  async function runInteractive(cwd: string, projectName: string) {
    const child = createNextApp([projectName], { cwd }, nextTgzFilename)
    let output = ''
    child.stdout?.on('data', (data) => {
      output += data
      if (stripAnsi(output).includes(RECOMMENDED_PROMPT)) child.kill()
    })
    const exitCode = await new Promise<number | null>((resolve) => {
      child.on('exit', (code) => resolve(code))
    })
    return { exitCode, output: stripAnsi(output) }
  }

  it('reports option-independent conflicts before the interactive prompts', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'interactive-conflict'
      const app = join(cwd, projectName)
      await createScratchEntries(app)
      await writeFile(join(app, 'package.json'), '{}\n')

      const { exitCode, output } = await runInteractive(cwd, projectName)
      expect(output).not.toContain(RECOMMENDED_PROMPT)
      expect(exitCode).toBe(1)
      expect(output).toMatch(/^\s+package\.json$/m)
      expect(output).not.toMatch(/^\s+tmp\/$/m)
      expect(output).toMatch(/depending on the options/)
    })
  })

  it('prompts as usual when only unrelated entries exist', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'interactive-unrelated'
      await createScratchEntries(join(cwd, projectName))

      const { output } = await runInteractive(cwd, projectName)
      expect(output).toContain(RECOMMENDED_PROMPT)
    })
  })
})
