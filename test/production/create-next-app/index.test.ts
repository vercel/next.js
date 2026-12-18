import { chmod, mkdir, readFile, writeFile } from 'fs/promises'
import { join } from 'path'
import {
  writeAgentFeedbackFiles,
  writeAgentFiles,
  writeAgentUpgradeFiles,
} from 'next/dist/server/lib/generate-agent-files'
import {
  resolveNextTgzFilename,
  run,
  getPreferencesDir,
  useTempDir,
  projectFilesShouldExist,
  projectFilesShouldNotExist,
} from './utils'

describe('create-next-app', () => {
  let nextTgzFilename: string

  beforeAll(() => {
    nextTgzFilename = resolveNextTgzFilename()
  })

  it.each([
    { flags: ['--ts', '--app'], configFile: 'next.config.ts', enabled: true },
    { flags: ['--js', '--app'], configFile: 'next.config.mjs', enabled: true },
    {
      flags: ['--ts', '--app', '--no-cache-components'],
      configFile: 'next.config.ts',
      enabled: false,
    },
    {
      flags: ['--ts', '--no-app'],
      configFile: 'next.config.ts',
      enabled: false,
    },
    { flags: ['--ts', '--api'], configFile: 'next.config.ts', enabled: true },
    { flags: ['--js', '--api'], configFile: 'next.config.mjs', enabled: true },
    {
      flags: ['--ts', '--api', '--no-cache-components'],
      configFile: 'next.config.ts',
      enabled: false,
    },
    {
      flags: ['--js', '--api', '--no-cache-components'],
      configFile: 'next.config.mjs',
      enabled: false,
    },
  ])(
    'should set Cache Components to $enabled with $flags',
    async ({ flags, configFile, enabled }) => {
      const Conf = require('next/dist/compiled/conf')

      await useTempDir(async (cwd) => {
        const conf = new Conf({
          projectName: 'create-next-app',
          cwd: getPreferencesDir(cwd),
        })
        conf.clear()
        const projectName = 'cache-components'
        const res = await run(
          [projectName, ...flags, '--skip-install'],
          nextTgzFilename,
          { cwd, env: { ...process.env, CI: '1' } }
        )
        expect(res.exitCode).toBe(0)
        const config = await readFile(
          join(cwd, projectName, configFile),
          'utf8'
        )
        if (enabled) {
          expect(config).toContain('cacheComponents: true')
          expect(config).toContain('partialPrefetching: true')
        } else {
          expect(config).not.toContain('cacheComponents:')
          expect(config).not.toContain('partialPrefetching:')
        }
      })
    }
  )

  it.each([
    ['--eslint', '^6'],
    ['--biome', '^7'],
    ['--no-linter', '^7'],
  ])('selects TypeScript dependencies for %s', async (linter, version) => {
    await useTempDir(async (cwd) => {
      const projectName = 'ts-version'
      await run(
        [
          projectName,
          '--yes',
          '--ts',
          linter,
          '--skip-install',
          '--disable-git',
        ],
        nextTgzFilename,
        { cwd }
      )
      const packageJson = JSON.parse(
        await readFile(join(cwd, projectName, 'package.json'), 'utf8')
      )
      expect(packageJson.devDependencies.typescript).toBe(version)
      expect(packageJson.devDependencies['@types/node']).toBe('^22')
    })
  })

  it('should list both agent feedback flags in help', async () => {
    await useTempDir(async (cwd) => {
      const res = await run(['--help'], nextTgzFilename, {
        cwd,
        stdio: 'pipe',
      })

      expect(res.stdout).toContain('--agent-feedback')
      expect(res.stdout).toContain('--no-agent-feedback')
    })
  })

  it('should not create if the target directory is not empty', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'non-empty-dir'
      await mkdir(join(cwd, projectName))
      const pkg = join(cwd, projectName, 'package.json')
      await writeFile(pkg, `{ "name": "${projectName}" }`)

      const res = await run(
        [
          projectName,
          '--ts',
          '--app',
          '--no-linter',
          '--no-tailwind',
          '--no-src-dir',
          '--no-import-alias',
          '--no-react-compiler',
          '--no-agents-md',
          ...(process.env.NEXT_RSPACK ? ['--rspack'] : []),
        ],
        nextTgzFilename,
        {
          cwd,
          reject: false,
        }
      )
      expect(res.exitCode).toBe(1)
      expect(res.stdout).toMatch(/contains files that could conflict/)
    })
  })

  it('should not create if the target directory is not writable', async () => {
    const expectedErrorMessage =
      /you do not have write permissions for this folder|EPERM: operation not permitted/

    await useTempDir(async (cwd) => {
      const projectName = 'dir-not-writable'
      // Create writable preferences before restricting the app's parent directory.
      await mkdir(getPreferencesDir(cwd))

      try {
        await chmod(cwd, 0o500)

        // if the folder isn't able to be write restricted we can't test so skip
        if (
          await writeFile(join(cwd, 'test'), 'hello')
            .then(() => true)
            .catch(() => false)
        ) {
          console.warn(
            `Test folder is not write restricted skipping write permission test`
          )
          return
        }

        const res = await run(
          [
            projectName,
            '--ts',
            '--app',
            '--eslint',
            '--no-tailwind',
            '--no-src-dir',
            '--no-import-alias',
            '--no-react-compiler',
            '--no-agents-md',
            ...(process.env.NEXT_RSPACK ? ['--rspack'] : []),
          ],
          nextTgzFilename,
          {
            cwd,
            reject: false,
          }
        )

        expect(res.stderr).toMatch(expectedErrorMessage)
        expect(res.exitCode).toBe(1)
      } finally {
        await chmod(cwd, 0o700)
      }
    }).catch((err) => {
      if (!expectedErrorMessage.test(err.message)) {
        throw err
      }
    })
  })

  it('should exit with a non-zero code when dependency installation fails', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'install-fails'
      const res = await run(
        [
          projectName,
          '--ts',
          '--app',
          '--no-linter',
          '--no-tailwind',
          '--no-src-dir',
          '--no-import-alias',
          '--no-react-compiler',
          '--no-agents-md',
        ],
        // A missing local tarball makes `npm install` fail without network.
        join(cwd, 'does-not-exist', 'next.tgz'),
        {
          cwd,
          reject: false,
          // Install `next` from the missing tarball instead of the packed one.
          env: { NEXT_TEST_PKG_PATHS: '' },
        }
      )
      expect(res.stdout).toContain('Aborting installation.')
      expect(res.exitCode).toBe(1)
    })
  })

  it('should create AGENTS.md with --agents-md flag', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'with-agents-md'

      const res = await run(
        [
          projectName,
          '--ts',
          '--app',
          '--no-linter',
          '--no-tailwind',
          '--no-src-dir',
          '--no-import-alias',
          '--no-react-compiler',
          '--agents-md',
          '--no-agent-feedback',
          '--skip-install',
          ...(process.env.NEXT_RSPACK ? ['--rspack'] : []),
        ],
        nextTgzFilename,
        {
          cwd,
        }
      )
      expect(res.exitCode).toBe(0)
      projectFilesShouldExist({
        cwd,
        projectName,
        files: ['AGENTS.md'],
      })
      const agentsMd = await readFile(
        join(cwd, projectName, 'AGENTS.md'),
        'utf8'
      )
      expect(agentsMd).toContain('<!-- BEGIN:nextjs-agent-rules -->')
      expect(agentsMd).not.toContain('nextjs-agent-feedback')
      expect(agentsMd).toContain('<!-- BEGIN:nextjs-agent-upgrade -->')
      expect(writeAgentUpgradeFiles(join(cwd, projectName)).agentsMd).toBe(
        'unchanged'
      )
    })
  })

  it('should write the agent feedback block to AGENTS.md with --agents-md --agent-feedback', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'with-agents-md-and-feedback'

      const res = await run(
        [
          projectName,
          '--ts',
          '--app',
          '--no-linter',
          '--no-tailwind',
          '--no-src-dir',
          '--no-import-alias',
          '--no-react-compiler',
          '--agents-md',
          '--agent-feedback',
          '--skip-install',
          ...(process.env.NEXT_RSPACK ? ['--rspack'] : []),
        ],
        nextTgzFilename,
        {
          cwd,
        }
      )
      expect(res.exitCode).toBe(0)

      const projectDir = join(cwd, projectName)
      const agentsMd = await readFile(join(projectDir, 'AGENTS.md'), 'utf8')
      const rulesIdx = agentsMd.indexOf('<!-- BEGIN:nextjs-agent-rules -->')
      const feedbackIdx = agentsMd.indexOf(
        '<!-- BEGIN:nextjs-agent-feedback -->'
      )
      expect(rulesIdx).toBeGreaterThanOrEqual(0)
      expect(feedbackIdx).toBeGreaterThan(rulesIdx)

      // `next dev` rewrites AGENTS.md when its blocks differ, so the scaffolded
      // file must match byte-for-byte or the initial commit is immediately dirty.
      expect(writeAgentFiles(projectDir).agentsMd).toBe('unchanged')
      expect(writeAgentFeedbackFiles(projectDir).agentsMd).toBe('unchanged')
      expect(agentsMd).toContain('<!-- BEGIN:nextjs-agent-upgrade -->')
      expect(writeAgentUpgradeFiles(projectDir).agentsMd).toBe('unchanged')
    })
  })

  it('should not create AGENTS.md with --no-agents-md flag', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'without-agents-md'

      const res = await run(
        [
          projectName,
          '--ts',
          '--app',
          '--no-linter',
          '--no-tailwind',
          '--no-src-dir',
          '--no-import-alias',
          '--no-react-compiler',
          '--no-agents-md',
          '--skip-install',
          ...(process.env.NEXT_RSPACK ? ['--rspack'] : []),
        ],
        nextTgzFilename,
        {
          cwd,
        }
      )
      expect(res.exitCode).toBe(0)
      projectFilesShouldNotExist({
        cwd,
        projectName,
        files: ['AGENTS.md'],
      })
    })
  })

  it('should enable agent feedback with --agent-feedback', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'with-agent-feedback'

      const res = await run(
        [
          projectName,
          '--ts',
          '--app',
          '--no-linter',
          '--no-tailwind',
          '--no-src-dir',
          '--no-import-alias',
          '--no-react-compiler',
          '--no-agents-md',
          '--agent-feedback',
          '--skip-install',
          ...(process.env.NEXT_RSPACK ? ['--rspack'] : []),
        ],
        nextTgzFilename,
        {
          cwd,
        }
      )
      expect(res.exitCode).toBe(0)
      expect(
        await readFile(join(cwd, projectName, 'next.config.ts'), 'utf8')
      ).toContain('\n  experimental: {\n    agentFeedback: true,\n  },\n')
      projectFilesShouldNotExist({
        cwd,
        projectName,
        files: ['AGENTS.md'],
      })
    })
  })

  it('should print assumed defaults when flags are partially provided', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'partial-flags'

      const res = await run(
        [
          projectName,
          '--ts',
          '--tailwind',
          '--app',
          '--skip-install',
          ...(process.env.NEXT_RSPACK ? ['--rspack'] : []),
        ],
        nextTgzFilename,
        {
          cwd,
          stdio: 'pipe',
        }
      )
      expect(res.exitCode).toBe(0)

      // Extract the defaults block from stdout
      const defaultsMatch = res.stdout.match(
        /Using defaults for unprovided options:\n\n([\s\S]*?)\n\nCreating/
      )
      expect(defaultsMatch).not.toBeNull()
      expect(defaultsMatch[1]).toMatchInlineSnapshot(`
        "  --eslint                ESLint (use --biome for Biome, --no-linter for None)
          --no-react-compiler     No React Compiler (use --react-compiler for React Compiler)
          --no-src-dir            No src/ directory (use --src-dir for src/ directory)
          --cache-components      Cache Components (use --no-cache-components for No Cache Components)
          --agents-md             AGENTS.md (use --no-agents-md for No AGENTS.md)
          --no-agent-feedback     No agent feedback (use --agent-feedback for Agent feedback)
          --import-alias          "@/*""
      `)
    })
  })

  it.each(['--no-linter', '--no-eslint'])(
    'should not print an assumed linter default when %s is provided',
    async (flag) => {
      await useTempDir(async (cwd) => {
        const projectName = 'no-linter-flag'

        const res = await run(
          [
            projectName,
            '--ts',
            '--tailwind',
            '--app',
            flag,
            '--skip-install',
            ...(process.env.NEXT_RSPACK ? ['--rspack'] : []),
          ],
          nextTgzFilename,
          {
            cwd,
            stdio: 'pipe',
          }
        )
        expect(res.exitCode).toBe(0)
        expect(res.stdout).toContain('Using defaults for unprovided options')
        expect(res.stdout).not.toContain('--eslint')
      })
    }
  )

  it('should not print assumed defaults when all flags are provided', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'all-flags'

      const res = await run(
        [
          projectName,
          '--ts',
          '--app',
          '--eslint',
          '--tailwind',
          '--no-src-dir',
          '--no-import-alias',
          '--no-react-compiler',
          '--no-cache-components',
          '--no-agents-md',
          '--no-agent-feedback',
          '--skip-install',
          ...(process.env.NEXT_RSPACK ? ['--rspack'] : []),
        ],
        nextTgzFilename,
        {
          cwd,
          stdio: 'pipe',
        }
      )
      expect(res.exitCode).toBe(0)
      expect(res.stdout).not.toContain('Using defaults for unprovided options')
      expect(
        await readFile(join(cwd, projectName, 'next.config.ts'), 'utf8')
      ).not.toContain('agentFeedback')
    })
  })

  it('should not print assumed defaults with --yes flag', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'yes-flag'

      const res = await run(
        [projectName, '--yes', '--skip-install'],
        nextTgzFilename,
        {
          cwd,
          stdio: 'pipe',
        }
      )
      expect(res.exitCode).toBe(0)
      expect(res.stdout).not.toContain('Using defaults for unprovided options')
    })
  })

  it('should not install dependencies if --skip-install', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'empty-dir'

      const res = await run(
        [
          projectName,
          '--ts',
          '--app',
          '--no-linter',
          '--no-tailwind',
          '--no-src-dir',
          '--no-import-alias',
          '--skip-install',
          '--no-react-compiler',
          '--no-agents-md',
          ...(process.env.NEXT_RSPACK ? ['--rspack'] : []),
        ],
        nextTgzFilename,
        {
          cwd,
        }
      )
      expect(res.exitCode).toBe(0)
      projectFilesShouldExist({
        cwd,
        projectName,
        files: ['.gitignore', 'package.json'],
      })
      projectFilesShouldNotExist({ cwd, projectName, files: ['node_modules'] })
    })
  })

  it('should print success and next steps commands when creating an app from template', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'success-message'

      const res = await run(
        [
          projectName,
          '--ts',
          '--app',
          '--no-linter',
          '--no-tailwind',
          '--no-src-dir',
          '--no-import-alias',
          '--skip-install',
          '--no-react-compiler',
          '--no-agents-md',
          '--no-agent-feedback',
          ...(process.env.NEXT_RSPACK ? ['--rspack'] : []),
        ],
        nextTgzFilename,
        {
          cwd,
          stdio: 'pipe',
        }
      )
      expect(res.exitCode).toBe(0)
      expect(res.stdout).toContain('Created success-message')
      expect(res.stdout).toContain(
        'Inside that directory, you can run several commands:'
      )
      expect(res.stdout).toContain('Starts the development server.')
      expect(res.stdout).toContain('We suggest that you begin by typing:')
    })
  })

  it('should replace all import alias occurrences when custom --import-alias is specified', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'custom-import-alias'

      // Pre-seed an allowed folder with a file containing multiple import alias occurrences
      // to ensure all occurrences within the same file are replaced.
      await mkdir(join(cwd, projectName, 'docs'), { recursive: true })
      await writeFile(
        join(cwd, projectName, 'docs', 'example.ts'),
        'import a from "@/components/a";\nimport b from "@/components/b";\n'
      )

      const res = await run(
        [
          projectName,
          '--ts',
          '--no-app',
          '--eslint',
          '--no-tailwind',
          '--no-src-dir',
          '--import-alias=@acme/*',
          '--skip-install',
          '--no-react-compiler',
          '--no-agents-md',
          '--no-agent-feedback',
          ...(process.env.NEXT_RSPACK ? ['--rspack'] : []),
        ],
        nextTgzFilename,
        {
          cwd,
        }
      )
      expect(res.exitCode).toBe(0)
      const tsConfig = JSON.parse(
        await readFile(join(cwd, projectName, 'tsconfig.json'), 'utf8')
      )
      expect(tsConfig.compilerOptions.paths).toEqual({
        '@acme/*': ['./*'],
      })
      const pageContent = await readFile(
        join(cwd, projectName, 'pages/index.tsx'),
        'utf8'
      )
      expect(pageContent).toContain('@acme/styles/Home.module.css')
      expect(pageContent).not.toContain('@/styles/Home.module.css')

      const appContent = await readFile(
        join(cwd, projectName, 'pages/_app.tsx'),
        'utf8'
      )
      expect(appContent).toContain('@acme/styles/globals.css')
      expect(appContent).not.toContain('@/styles/globals.css')

      const docContent = await readFile(
        join(cwd, projectName, 'docs', 'example.ts'),
        'utf8'
      )
      expect(docContent).toContain('@acme/components/a')
      expect(docContent).toContain('@acme/components/b')
      expect(docContent).not.toContain('@/components/')
    })
  })
})
