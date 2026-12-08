import {
  FULL_EXAMPLE_PATH,
  projectFilesShouldExist,
  run,
  useTempDir,
} from '../utils'
import { prepareYarnTest, yarnProjectFiles as files } from './yarn.util'

describe('create-next-app with package manager yarn', () => {
  let nextTgzFilename: string

  beforeAll(async () => {
    nextTgzFilename = await prepareYarnTest()
  })

  it('should use yarn when user-agent is yarn with example', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'user-agent-yarn-with-example'
      const res = await run(
        [projectName, '--example', FULL_EXAMPLE_PATH],
        nextTgzFilename,
        {
          cwd,
          env: { npm_config_user_agent: 'yarn' },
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
