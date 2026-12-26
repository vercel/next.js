import execa from 'execa'
import { readFile } from 'fs/promises'
import { join } from 'path'
import { resolveNextTgzFilename, run, useTempDir } from './utils'

describe('create-next-app Biome configuration', () => {
  let nextTgzFilename: string

  beforeAll(() => {
    nextTgzFilename = resolveNextTgzFilename()
  })

  it('should match biome.json snapshot', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'test-biome-snapshot'
      const { exitCode } = await run(
        [
          projectName,
          '--ts',
          '--biome',
          '--no-tailwind',
          '--no-src-dir',
          '--app',
          '--no-import-alias',
          '--no-react-compiler',
          '--no-agents-md',
          '--skip-install',
        ],
        nextTgzFilename,
        { cwd }
      )

      expect(exitCode).toBe(0)

      const projectDir = join(cwd, projectName)
      const biomeConfig = await readFile(join(projectDir, 'biome.json'), 'utf8')

      expect(biomeConfig).toMatchSnapshot()
    })
  })

  it.each([
    ['--ultracite', true],
    ['--biome --ultracite', true],
    ['--biome', false],
    ['--eslint --ultracite', false],
    ['--no-linter --ultracite', false],
  ])('should handle the Ultracite presets for %s', async (flags, enabled) => {
    await useTempDir(async (cwd) => {
      const projectName = 'test-ultracite-flags'
      const { exitCode } = await run(
        [projectName, '--ts', ...flags.split(' '), '--skip-install'],
        nextTgzFilename,
        { cwd }
      )
      expect(exitCode).toBe(0)

      const projectDir = join(cwd, projectName)
      const { scripts, devDependencies } = JSON.parse(
        await readFile(join(projectDir, 'package.json'), 'utf8')
      )

      if (enabled) {
        const biomeConfig = JSON.parse(
          await readFile(join(projectDir, 'biome.json'), 'utf8')
        )
        expect(biomeConfig.extends).toEqual([
          'ultracite/biome/core',
          'ultracite/biome/react',
          'ultracite/biome/next',
        ])
        expect(scripts.lint).toBe('ultracite check')
        expect(scripts.format).toBe('ultracite fix')
        expect(devDependencies).toHaveProperty('ultracite')
        expect(devDependencies).toHaveProperty(['@biomejs/biome'])
        expect(devDependencies).not.toHaveProperty('eslint')
      } else {
        expect(devDependencies).not.toHaveProperty('ultracite')
      }
    })
  })

  it.each([
    '--ts --app --tailwind',
    // The template with the most exceptions to the presets.
    '--ts --no-app --no-tailwind --src-dir',
  ])('should pass the Ultracite presets with %s', async (flags) => {
    await useTempDir(async (cwd) => {
      const projectName = 'test-ultracite-check'
      const { exitCode } = await run(
        [projectName, '--ultracite', ...flags.split(' ')],
        nextTgzFilename,
        { cwd }
      )
      expect(exitCode).toBe(0)

      const lint = await execa('npm', ['run', 'lint'], {
        cwd: join(cwd, projectName),
      })
      expect(lint.exitCode).toBe(0)
      expect(lint.stdout + lint.stderr).toContain('Checked')
    })
  })

  it('should run biome check successfully on generated TypeScript project', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'test-biome-ts-check'
      const { exitCode } = await run(
        [
          projectName,
          '--ts',
          '--biome',
          '--no-tailwind',
          '--no-src-dir',
          '--app',
          '--no-import-alias',
          '--no-react-compiler',
          '--no-agents-md',
        ],
        nextTgzFilename,
        { cwd }
      )

      expect(exitCode).toBe(0)

      const projectDir = join(cwd, projectName)

      // Run biome check on the generated project
      const { exitCode: biomeExitCode, stdout } = await execa(
        'npm',
        ['run', 'lint'],
        {
          cwd: projectDir,
        }
      )

      expect(biomeExitCode).toBe(0)
      expect(stdout).toContain('Checked')
    })
  })
})
