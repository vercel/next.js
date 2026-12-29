import {
  resolveNextTgzFilename,
  run,
  shouldBeTemplateProject,
  useTempDir,
} from './utils'

// Cold `npm install` on a fresh CI runner can exceed Jest's default 60s timeout.
jest.setTimeout(180_000)

describe('create-next-app --example', () => {
  let nextTgzFilename: string

  beforeAll(() => {
    nextTgzFilename = resolveNextTgzFilename()
  })

  it('should create if --example value is default', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'example-default'
      const res = await run(
        [
          projectName,
          '--js',
          '--no-app',
          '--no-tailwind',
          '--eslint',
          '--no-src-dir',
          '--no-react-compiler',
          '--no-agents-md',
          '--example',
          'default',
          '--import-alias=@/*',
          ...(process.env.NEXT_RSPACK ? ['--rspack'] : []),
        ],
        nextTgzFilename,
        {
          cwd,
        }
      )

      expect(res.exitCode).toBe(0)
      shouldBeTemplateProject({
        cwd,
        projectName,
        template: 'default',
        mode: 'js',
      })
    })
  })
})
