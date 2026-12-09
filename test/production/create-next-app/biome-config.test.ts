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
