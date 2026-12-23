import {
  resolveNextTgzFilename,
  run,
  shouldBeTemplateProject,
  useTempDir,
} from './utils'

// Cold `npm install` on a fresh CI runner can exceed Jest's default 60s timeout.
jest.setTimeout(180_000)

// TODO: investigate why this test stalls on yarn install when
// stdin is piped instead of inherited on windows
// @force-gate !windows
describe('create-next-app --example', () => {
  let nextTgzFilename: string

  beforeAll(() => {
    nextTgzFilename = resolveNextTgzFilename()
  })

  it('should fall back to default template if failed to download', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'fallback-to-default'
      const res = await run(
        [
          projectName,
          '--js',
          '--no-tailwind',
          '--eslint',
          '--app',
          '--example',
          '__internal-testing-retry',
          '--import-alias=@/*',
          ...(process.env.NEXT_RSPACK ? ['--rspack'] : []),
        ],
        nextTgzFilename,
        {
          cwd,
          input: '\n', // 'Yes' to retry
          stdio: 'pipe',
        }
      )

      expect(res.exitCode).toBe(0)
      shouldBeTemplateProject({
        cwd,
        projectName,
        template: 'app',
        mode: 'js',
      })
    })
  })
})
