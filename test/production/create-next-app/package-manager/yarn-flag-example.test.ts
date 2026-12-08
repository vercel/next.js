import {
  FULL_EXAMPLE_PATH,
  projectFilesShouldExist,
  useTempDir,
} from '../utils'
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

  it('should use yarn for --use-yarn flag with example', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'use-yarn-with-example'
      const res = await runYarnTest(
        [projectName, '--use-yarn', '--example', FULL_EXAMPLE_PATH],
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
})
