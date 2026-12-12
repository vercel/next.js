import { projectFilesShouldExist, useTempDir } from '../utils'
import {
  prepareYarnTest,
  runYarnTest,
  yarnProjectFiles as files,
} from './yarn.util'

jest.setTimeout(180_000)

describe('create-next-app with package manager yarn', () => {
  let nextTgzFilename: string

  beforeAll(async () => {
    nextTgzFilename = await prepareYarnTest()
  })

  it('should use yarn for --use-yarn flag', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'use-yarn'
      const res = await runYarnTest(
        [
          projectName,
          '--ts',
          '--app',
          '--use-yarn',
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
})
