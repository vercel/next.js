import execa from 'execa'
import { join } from 'path'
import { resolveNextTgzFilename, run, useTempDir } from './utils'

describe('create-next-app Biome configuration', () => {
  let nextTgzFilename: string

  beforeAll(() => {
    nextTgzFilename = resolveNextTgzFilename()
  })

  it('should format code with biome successfully', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'test-biome-format'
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

      // Run biome format on the generated project
      const { exitCode: biomeFormatCode, stdout } = await execa(
        'npm',
        ['run', 'format'],
        {
          cwd: projectDir,
        }
      )

      expect(biomeFormatCode).toBe(0)
      expect(stdout).toContain('Formatted')
    })
  })
})
