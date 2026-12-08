import { projectFilesShouldExist, run, useTempDir } from '../utils'
import { prepareYarnTest, yarnProjectFiles as files } from './yarn.util'

describe('create-next-app with package manager yarn', () => {
  let nextTgzFilename: string

  beforeAll(async () => {
    nextTgzFilename = await prepareYarnTest()
  })

  it('should use yarn when user-agent is yarn', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'user-agent-yarn'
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
