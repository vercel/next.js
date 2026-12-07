import { readFileSync } from 'fs'
import { join } from 'path'
import {
  createNextApp,
  projectFilesShouldExist,
  resolveNextTgzFilename,
  useTempDir,
} from './utils'

function expectTurbopackTailwindSetup(cwd: string, projectName: string) {
  const projectRoot = join(cwd, projectName)
  const pkg = require(join(projectRoot, 'package.json'))
  expect(pkg.devDependencies).toMatchObject({
    '@tailwindcss/turbopack': '4.3.3',
    tailwindcss: '4.3.3',
  })
  expect(pkg.devDependencies).not.toHaveProperty('@tailwindcss/postcss')
  expect(readFileSync(join(projectRoot, 'next.config.ts'), 'utf8')).toContain(
    'loaders: ["@tailwindcss/turbopack"]'
  )
}

describe('create-next-app prompts', () => {
  let nextTgzFilename: string

  beforeAll(() => {
    nextTgzFilename = resolveNextTgzFilename()
  })

  it('should use default for --tailwind when other flags are provided', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'tw'
      const childProcess = createNextApp(
        [
          projectName,
          '--ts',
          '--app',
          '--eslint',
          '--no-src-dir',
          '--no-import-alias',
          '--no-react-compiler',
          '--no-agents-md',
        ],
        {
          cwd,
        },
        nextTgzFilename
      )

      // No stdin interaction needed - defaults are used automatically
      await new Promise<void>((resolve) => {
        childProcess.on('exit', async (exitCode) => {
          expect(exitCode).toBe(0)
          // Default is Tailwind enabled
          projectFilesShouldExist({
            cwd,
            projectName,
            files: ['next.config.ts'],
          })
          resolve()
        })
      })

      expectTurbopackTailwindSetup(cwd, projectName)
      expect(
        readFileSync(join(cwd, projectName, 'next.config.ts'), 'utf8')
      ).toContain('cacheComponents: true')
    })
  })

  it('should not prompt user for choice and use defaults if --yes is defined', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'yes-we-can'
      const childProcess = createNextApp(
        [projectName, '--yes'],
        {
          cwd,
        },
        nextTgzFilename
      )

      await new Promise<void>((resolve) => {
        childProcess.on('exit', async (exitCode) => {
          expect(exitCode).toBe(0)
          projectFilesShouldExist({
            cwd,
            projectName,
            files: [
              'app',
              'package.json',
              'next.config.ts',
              'tsconfig.json',
              'AGENTS.md',
            ],
          })
          resolve()
        })
      })

      const pkg = require(join(cwd, projectName, 'package.json'))
      expect(pkg.name).toBe(projectName)
      expectTurbopackTailwindSetup(cwd, projectName)
      const tsConfig = require(join(cwd, projectName, 'tsconfig.json'))
      expect(tsConfig.compilerOptions.paths).toMatchInlineSnapshot(`
        {
          "@/*": [
            "./*",
          ],
        }
      `)
      expect(
        readFileSync(join(cwd, projectName, 'next.config.ts'), 'utf8')
      ).not.toContain('agentFeedback')
      expect(
        readFileSync(join(cwd, projectName, 'next.config.ts'), 'utf8')
      ).toContain('cacheComponents: true')
    })
  })

  it('should use recommended defaults when user selects that option', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'recommended-defaults'
      const childProcess = createNextApp(
        [projectName],
        {
          cwd,
        },
        nextTgzFilename
      )

      await new Promise<void>((resolve) => {
        let output = ''
        childProcess.stdout.on('data', (data) => {
          output += data
          process.stdout.write(data)
        })

        childProcess.on('exit', async (exitCode) => {
          expect(exitCode).toBe(0)
          expect(output).toContain('Agent feedback')
          expect(output).not.toMatch(/agents prepare anonymized feedback/)
          projectFilesShouldExist({
            cwd,
            projectName,
            files: [
              'app',
              'package.json',
              'next.config.ts', // tailwind
              'tsconfig.json', // typescript
              'AGENTS.md', // agent instructions
            ],
          })
          resolve()
        })

        // Select "Yes, use recommended defaults" (default option, just press enter)
        childProcess.stdin.write('\n')
      })

      const pkg = require(join(cwd, projectName, 'package.json'))
      expect(pkg.name).toBe(projectName)
      expectTurbopackTailwindSetup(cwd, projectName)
      expect(
        readFileSync(join(cwd, projectName, 'next.config.ts'), 'utf8')
      ).toContain('\n  experimental: {\n    agentFeedback: true,\n  },\n')
      expect(
        readFileSync(join(cwd, projectName, 'next.config.ts'), 'utf8')
      ).toContain('cacheComponents: true')
    })
  })
})
