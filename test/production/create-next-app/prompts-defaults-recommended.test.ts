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

  it('should use recommended defaults when user selects that option', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'recommended-defaults'
      const childProcess = createNextApp(
        [projectName],
        {
          cwd,
        },
        nextTgzFilename
      )

      await new Promise<void>((resolve) => {
        let output = ''
        childProcess.stdout.on('data', (data) => {
          output += data
          process.stdout.write(data)
        })

        childProcess.on('exit', async (exitCode) => {
          expect(exitCode).toBe(0)
          expect(output).toContain('Agent feedback')
          expect(output).not.toMatch(/agents prepare anonymized feedback/)
          projectFilesShouldExist({
            cwd,
            projectName,
            files: [
              'app',
              'package.json',
              'next.config.ts', // tailwind
              'tsconfig.json', // typescript
              'AGENTS.md', // agent instructions
            ],
          })
          resolve()
        })

        // Select "Yes, use recommended defaults" (default option, just press enter)
        childProcess.stdin.write('\n')
      })

      const pkg = require(join(cwd, projectName, 'package.json'))
      expect(pkg.name).toBe(projectName)
      expectTurbopackTailwindSetup(cwd, projectName)
      expect(
        readFileSync(join(cwd, projectName, 'next.config.ts'), 'utf8')
      ).toContain('\n  experimental: {\n    agentFeedback: true,\n  },\n')
      expect(
        readFileSync(join(cwd, projectName, 'next.config.ts'), 'utf8')
      ).toContain('cacheComponents: true')
    })
  })
})
