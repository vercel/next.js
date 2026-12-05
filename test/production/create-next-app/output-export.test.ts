import execa from 'execa'
import { existsSync } from 'fs'
import { readFile } from 'fs/promises'
import { join } from 'path'
import {
  getPreferencesDir,
  projectFilesShouldNotExist,
  resolveNextTgzFilename,
  run,
  useTempDir,
} from './utils'

// The build tests run create-next-app with a real `npm install`, then
// `next build`. 180s covers a cold install plus build with headroom.
const BUILD_TIMEOUT_MS = 180_000

describe('create-next-app --output-export', () => {
  let nextTgzFilename: string

  beforeAll(() => {
    nextTgzFilename = resolveNextTgzFilename()
  })

  it('should list --output-export in help', async () => {
    await useTempDir(async (cwd) => {
      const res = await run(['--help'], nextTgzFilename, {
        cwd,
        stdio: 'pipe',
      })
      expect(res.stdout).toContain('--output-export')
    })
  })

  it.each([
    { flags: ['--ts', '--app', '--tailwind'], configFile: 'next.config.ts' },
    {
      flags: ['--js', '--app', '--no-tailwind'],
      configFile: 'next.config.mjs',
    },
    { flags: ['--ts', '--app', '--empty'], configFile: 'next.config.ts' },
    { flags: ['--ts', '--no-app'], configFile: 'next.config.ts' },
    { flags: ['--ts', '--app', '--rspack'], configFile: 'next.config.ts' },
  ])(
    'should write a static export config with $flags',
    async ({ flags, configFile }) => {
      await useTempDir(async (cwd) => {
        const projectName = 'output-export-config'
        const res = await run(
          [projectName, ...flags, '--output-export', '--skip-install'],
          nextTgzFilename,
          { cwd }
        )
        expect(res.exitCode).toBe(0)

        const config = await readFile(
          join(cwd, projectName, configFile),
          'utf8'
        )
        expect(config).toContain('output: "export"')
        expect(config).toMatch(/images: \{\s+unoptimized: true,\s+\}/)
        // Cache Components is not supported with `output: 'export'`.
        expect(config).not.toContain('cacheComponents:')
        expect(config).not.toContain('partialPrefetching:')
      })
    }
  )

  it('should not suggest Cache Components in the defaults summary', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'output-export-defaults'
      const res = await run(
        [projectName, '--output-export', '--skip-install'],
        nextTgzFilename,
        { cwd, stdio: 'pipe' }
      )
      expect(res.exitCode).toBe(0)
      expect(res.stdout).toContain('Using defaults for unprovided options')
      expect(res.stdout).not.toContain('--cache-components')
    })
  })

  it('should not enable Cache Components from saved preferences', async () => {
    const Conf = require('next/dist/compiled/conf')

    await useTempDir(async (cwd) => {
      const conf = new Conf({
        projectName: 'create-next-app',
        cwd: getPreferencesDir(cwd),
      })
      conf.set('preferences', { cacheComponents: true })

      const projectName = 'output-export-prefs'
      const res = await run(
        [projectName, '--yes', '--output-export', '--skip-install'],
        nextTgzFilename,
        { cwd }
      )
      expect(res.exitCode).toBe(0)

      const config = await readFile(
        join(cwd, projectName, 'next.config.ts'),
        'utf8'
      )
      expect(config).toContain('output: "export"')
      expect(config).not.toContain('cacheComponents:')
      // The flag is not saved as a preference.
      expect(conf.get('preferences')).not.toHaveProperty('outputExport')
    })
  })

  it.each([
    {
      flags: ['--cache-components'],
      message: "Cache Components is not yet supported with `output: 'export'`",
    },
    { flags: ['--api'], message: "isn't a static export project" },
  ])('should fail when combined with $flags', async ({ flags, message }) => {
    await useTempDir(async (cwd) => {
      const projectName = 'output-export-conflict'
      const res = await run(
        [projectName, '--output-export', ...flags, '--skip-install'],
        nextTgzFilename,
        { cwd, reject: false }
      )
      expect(res.exitCode).toBe(1)
      expect(res.stderr).toContain(message)
      expect(existsSync(join(cwd, projectName))).toBe(false)
    })
  })

  it('should ignore --output-export when using an example', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'output-export-example'
      const res = await run(
        [
          projectName,
          '--example',
          'basic-css',
          '--output-export',
          '--api',
          '--cache-components',
          '--skip-install',
        ],
        nextTgzFilename,
        { cwd }
      )
      expect(res.exitCode).toBe(0)
      for (const configFile of [
        'next.config.js',
        'next.config.mjs',
        'next.config.ts',
      ]) {
        const configPath = join(cwd, projectName, configFile)
        if (existsSync(configPath)) {
          expect(await readFile(configPath, 'utf8')).not.toContain(
            'output: "export"'
          )
        }
      }
    })
  })

  it.each([
    {
      name: 'App Router',
      flags: ['--ts', '--app', '--tailwind', '--eslint'],
      isApp: true,
    },
    {
      name: 'Pages Router',
      flags: ['--js', '--no-app', '--no-tailwind', '--src-dir', '--no-linter'],
      isApp: false,
    },
  ])(
    'should create a $name project that builds as a static export',
    async ({ flags, isApp }) => {
      await useTempDir(async (cwd) => {
        const projectName = 'output-export-build'
        const res = await run(
          [
            projectName,
            ...flags,
            '--output-export',
            '--no-agents-md',
            '--no-agent-feedback',
          ],
          nextTgzFilename,
          { cwd }
        )
        expect(res.exitCode).toBe(0)

        if (!isApp) {
          // API Routes can't be statically exported.
          projectFilesShouldNotExist({
            cwd,
            projectName,
            files: ['src/pages/api'],
          })
          const readme = await readFile(
            join(cwd, projectName, 'README.md'),
            'utf8'
          )
          expect(readme).not.toContain('/api/hello')
          expect(readme).not.toContain('`pages/api`')
        }

        // See `tryNextDev` in `./utils` for why next's bin is invoked
        // directly instead of through `node_modules/.bin`.
        const dir = join(cwd, projectName)
        const buildResult = await execa(
          'node',
          [join(dir, 'node_modules/next/dist/bin/next'), 'build'],
          { cwd: dir, stdio: 'inherit', reject: false }
        )
        expect(buildResult.exitCode).toBe(0)
        expect(existsSync(join(dir, 'out/index.html'))).toBe(true)
      })
    },
    BUILD_TIMEOUT_MS
  )
})
