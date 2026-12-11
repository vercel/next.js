import {
  projectShouldHaveNoGitChanges,
  resolveNextTgzFilename,
  tryNextDev,
  run,
  useTempDir,
} from '../utils'
import { shouldBeApiTemplateProject } from './app-api.util'

// Each test runs create-next-app with a real `npm install`, then `next build`
// and `next start`. When the npm cache is cold (the first install on a fresh
// CI runner), that install alone takes ~85s, which exceeds Jest's default 60s
// timeout. 180s covers a cold install plus build and start with headroom.
jest.setTimeout(180_000)

describe('create-next-app --api (Headless App)', () => {
  let nextTgzFilename: string

  beforeAll(() => {
    nextTgzFilename = resolveNextTgzFilename()
  })

  it('should create TypeScript project with --ts flag', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'app-ts'
      const { exitCode } = await run(
        [
          projectName,
          '--ts',
          '--api',
          '--no-src-dir',
          '--no-import-alias',
          '--no-agents-md',
          ...(process.env.NEXT_RSPACK ? ['--rspack'] : []),
        ],
        nextTgzFilename,
        {
          cwd,
        }
      )

      expect(exitCode).toBe(0)
      shouldBeApiTemplateProject({
        cwd,
        projectName,
        mode: 'ts',
      })
      await tryNextDev({ cwd, isApi: true, projectName })
      projectShouldHaveNoGitChanges({ cwd, projectName })
    })
  })
})
