import { retry } from 'next-test-utils'
import { join } from 'path'
import {
  createNextApp,
  getPreferencesDir,
  projectFilesShouldExist,
  resolveNextTgzFilename,
  useTempDir,
} from './utils'

describe('create-next-app prompts', () => {
  let nextTgzFilename: string

  beforeAll(() => {
    nextTgzFilename = resolveNextTgzFilename()
  })

  it('should show reuse previous settings option when preferences exist', async () => {
    const Conf = require('next/dist/compiled/conf')

    await useTempDir(async (cwd) => {
      // Manually set preferences to simulate a previous run
      const conf = new Conf({
        projectName: 'create-next-app',
        cwd: getPreferencesDir(cwd),
      })
      conf.set('preferences', {
        typescript: false,
        eslint: true,
        linter: 'eslint',
        tailwind: false,
        app: false,
        srcDir: false,
        importAlias: '@/*',
        customizeImportAlias: false,
        reactCompiler: false,
      })

      const projectName = 'reuse-prefs-project'
      const childProcess = createNextApp(
        [projectName],
        {
          cwd,
        },
        nextTgzFilename,
        false // Don't clear preferences
      )

      await new Promise<void>(async (resolve) => {
        let output = ''
        childProcess.stdout.on('data', (data) => {
          output += data
          process.stdout.write(data)
        })

        // Select "reuse previous settings" (cursor down once, then enter)
        childProcess.stdin.write('\u001b[B\n')

        await retry(async () => {
          expect(output).toMatch(/No, reuse previous settings/)
        })

        await retry(async () => {
          expect(output).toMatch(/agents prepare anonymized feedback/)
        })
        // Accept the default "Yes" for agent feedback.
        childProcess.stdin.write('\n')

        childProcess.on('exit', async (exitCode) => {
          expect(exitCode).toBe(0)
          projectFilesShouldExist({
            cwd,
            projectName,
            files: [
              'app', // always App Router, even with a saved `app: false`
              'package.json',
              'jsconfig.json', // javascript
            ],
          })
          resolve()
        })
      })

      const pkg = require(join(cwd, projectName, 'package.json'))
      expect(pkg.name).toBe(projectName)
    })
  })

  it('should prompt user to confirm reset preferences', async () => {
    await useTempDir(async (cwd) => {
      const childProcess = createNextApp(
        ['--reset'],
        {
          cwd,
        },
        nextTgzFilename
      )

      await new Promise<void>(async (resolve) => {
        childProcess.on('exit', async (exitCode) => {
          expect(exitCode).toBe(0)
          resolve()
        })
        let output = ''
        childProcess.stdout.on('data', (data) => {
          output += data
          process.stdout.write(data)
        })
        await retry(async () => {
          expect(output).toMatch(
            /Would you like to reset the saved preferences/
          )
        })
        // cursor forward, choose 'Yes' for reset preferences
        childProcess.stdin.write('\u001b[C\n')
        await retry(async () => {
          expect(output).toMatch(/The preferences have been reset successfully/)
        })
      })
    })
  })
})
