import { nextTestSetup } from 'e2e-utils'
import {
  findPort,
  killApp,
  renderViaHTTP,
  runNextCommandDev,
} from 'next-test-utils'
import path from 'path'

describe('removed next lint command', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  it.each([
    { args: ['lint'] },
    { args: ['lint', '--file', 'app/page.js'] },
    { args: ['lint', '--help'] },
  ])('prints migration guidance for $args', async ({ args }) => {
    const { code, stderr, stdout } = await next.runCommand(args)

    expect(code).toBe(1)
    expect(stdout).toBe('')
    expect(stderr).toContain(
      'The next lint command has been removed in Next.js 16'
    )
    expect(stderr).toContain('npx eslint .')
    expect(stderr).toContain(
      'npx @next/codemod@canary next-lint-to-eslint-cli .'
    )
    expect(stderr).toContain(
      'https://nextjs.org/docs/app/guides/upgrading/version-16#next-lint-command'
    )
  })

  it.each([
    { args: ['not-a-real-command'] },
    { args: ['linit'] },
    { args: ['dev', 'lint'] },
    { args: ['./lint'] },
  ])('uses the project directory diagnostic for $args', async ({ args }) => {
    const { code, stderr } = await next.runCommand(args)

    expect(code).toBe(1)
    expect(stderr).toContain('Invalid project directory provided')
  })

  it('runs the dev server for an existing project directory named lint', async () => {
    const port = await findPort()
    const app = await runNextCommandDev(
      ['lint', '--port', String(port)],
      undefined,
      { cwd: path.join(next.testDir, 'with-lint-directory') }
    )

    try {
      expect(app).toBeDefined()
      expect(await renderViaHTTP(port, '/')).toContain('Project named lint')
    } finally {
      if (app) {
        await killApp(app)
      }
    }
  })
})
