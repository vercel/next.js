import { readFileSync } from 'fs'
import { join } from 'path'
import { expectTurbopackTailwindSetup } from './prompts-defaults.util'
import {
  createNextApp,
  projectFilesShouldExist,
  resolveNextTgzFilename,
  useTempDir,
} from './utils'

describe('create-next-app prompts', () => {
  let nextTgzFilename: string

  beforeAll(() => {
    nextTgzFilename = resolveNextTgzFilename()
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
})
