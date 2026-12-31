import fs from 'fs'
import path from 'path'
import {
  command,
  DEFAULT_FILES,
  FULL_EXAMPLE_PATH,
  projectFilesShouldExist,
  resolveNextTgzFilename,
  run,
  pnpmTestEnv,
  useTempDir,
} from '../utils'

jest.setTimeout(180_000)

const lockFile = 'pnpm-lock.yaml'
const files = [...DEFAULT_FILES, lockFile]

// Match the monorepo's pinned pnpm so CNA's `pnpm install` doesn't drift to
// whichever version corepack happens to fetch as "latest" at test time.
const rootPackageManager: string =
  require('../../../../package.json').packageManager

describe('create-next-app with package manager pnpm', () => {
  let nextTgzFilename: string

  beforeAll(async () => {
    nextTgzFilename = resolveNextTgzFilename()
    await command('corepack', ['prepare', '--activate', rootPackageManager])
  })

  it('should use pnpm for --use-pnpm flag', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'use-pnpm'
      const res = await run(
        [
          projectName,
          '--ts',
          '--app',
          '--use-pnpm',
          '--no-linter',
          '--no-src-dir',
          '--no-tailwind',
          '--no-import-alias',
          '--no-react-compiler',
          '--no-agents-md',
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
        files,
      })
    })
  })

  it('should use pnpm when user-agent is pnpm', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'user-agent-pnpm'
      const res = await run(
        [
          projectName,
          '--ts',
          '--app',
          '--no-linter',
          '--no-src-dir',
          '--no-tailwind',
          '--no-import-alias',
          '--no-react-compiler',
          '--no-agents-md',
        ],
        nextTgzFilename,
        {
          cwd,
          env: { npm_config_user_agent: 'pnpm' },
        }
      )

      expect(res.exitCode).toBe(0)
      projectFilesShouldExist({
        cwd,
        projectName,
        files,
      })
    })
  })

  it.each([
    ['9.13.2', null, undefined],
    ['10.0.0', null, undefined],
    ['10.1.0', 'ignoredBuiltDependencies', '>=10.1.0 <11'],
    ['10.25.0', 'ignoredBuiltDependencies', '>=10.1.0 <11'],
    ['10.26.0', 'allowBuilds', '>=10.26.0'],
    ['11.0.0', 'allowBuilds', '>=10.26.0'],
    ['12.1.0', 'allowBuilds', '>=10.26.0'],
  ] as const)(
    'uses the workspace format for pnpm %s on PATH',
    async (version, setting, range) => {
      await useTempDir(async (cwd) => {
        const projectName = 'pnpm-workspace'
        await run([projectName, '--yes', '--skip-install'], nextTgzFilename, {
          cwd,
          env: pnpmTestEnv(cwd, version),
        })
        const manifest = JSON.parse(
          fs.readFileSync(path.join(cwd, projectName, 'package.json'), 'utf8')
        )
        expect(manifest.packageManager).toBeUndefined()
        expect(manifest.engines?.pnpm).toBe(range)
        const workspace = path.join(cwd, projectName, 'pnpm-workspace.yaml')
        if (setting === null) {
          expect(fs.existsSync(workspace)).toBe(false)
        } else {
          const yaml = fs.readFileSync(workspace, 'utf8')
          if (setting === 'allowBuilds') {
            expect(yaml).toContain('allowBuilds:')
            expect(yaml).toContain('sharp: false')
            expect(yaml).toContain('unrs-resolver: false')
            expect(yaml).not.toContain('ignoredBuiltDependencies:')
          } else {
            expect(yaml).toContain('ignoredBuiltDependencies:')
            expect(yaml).toContain('- sharp')
            expect(yaml).toContain('- unrs-resolver')
            expect(yaml).not.toContain('allowBuilds:')
          }
        }
      })
    }
  )

  it('should use pnpm for --use-pnpm flag with example', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'use-pnpm-with-example'
      const res = await run(
        [projectName, '--use-pnpm', '--example', FULL_EXAMPLE_PATH],
        nextTgzFilename,
        { cwd }
      )

      expect(res.exitCode).toBe(0)
      projectFilesShouldExist({
        cwd,
        projectName,
        files,
      })
    })
  })

  it('should use pnpm when user-agent is pnpm with example', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'user-agent-pnpm-with-example'
      const res = await run(
        [projectName, '--example', FULL_EXAMPLE_PATH],
        nextTgzFilename,
        {
          cwd,
          env: { npm_config_user_agent: 'pnpm' },
        }
      )

      expect(res.exitCode).toBe(0)
      projectFilesShouldExist({
        cwd,
        projectName,
        files,
      })
    })
  })
})
