import { retry } from 'next-test-utils'
import { readFileSync } from 'fs'
import { join } from 'path'
import stripAnsi from 'strip-ansi'
import {
  createNextApp,
  getPreferencesDir,
  resolveNextTgzFilename,
  useTempDir,
} from './utils'

export function runCacheComponentsPromptTest(promptCase: {
  saved: boolean | undefined
  reuse: boolean
  enabled: boolean
}) {
  describe('create-next-app prompts', () => {
    let nextTgzFilename: string

    beforeAll(() => {
      nextTgzFilename = resolveNextTgzFilename()
    })

    it.each([promptCase])(
      'should default Cache Components to $enabled with saved=$saved and reuse=$reuse',
      async ({ saved, reuse, enabled }) => {
        const Conf = require('next/dist/compiled/conf')

        await useTempDir(async (cwd) => {
          const conf = new Conf({
            projectName: 'create-next-app',
            cwd: getPreferencesDir(cwd),
          })
          conf.clear()
          if (saved !== undefined) {
            conf.set('preferences', { cacheComponents: saved })
          }

          const projectName = 'cache-components-prompt'
          const childProcess = createNextApp(
            [projectName],
            { cwd },
            nextTgzFilename,
            false
          )
          const exited = new Promise((resolve) => {
            childProcess.on('exit', resolve)
          })
          let output = ''
          childProcess.stdout.on('data', (data) => {
            output += data
          })

          const answer = async (prompt: string, input = '\n') => {
            await retry(async () => {
              expect(stripAnsi(output)).toContain(prompt)
            })
            childProcess.stdin.write(input)
          }

          // Saved preferences add a reuse option before the customize option.
          const selection = saved !== undefined && !reuse ? 2 : 1
          await answer(
            'Would you like to use the recommended Next.js defaults?',
            '\u001b[B'.repeat(selection) + '\n'
          )
          if (!reuse) {
            for (const prompt of [
              'Would you like to use TypeScript?',
              'Which linter would you like to use?',
              'stricter Ultracite presets for ESLint?',
              'Would you like to use React Compiler?',
              'Would you like to use Tailwind CSS?',
              'Would you like your code inside a',
              'Would you like to use Cache Components?',
              'Would you like to customize the import alias',
              'Would you like to include AGENTS.md',
            ]) {
              await answer(prompt)
            }
          }
          await answer('Would you like to help improve Next.js')
          expect(await exited).toBe(0)

          const config = readFileSync(
            join(cwd, projectName, 'next.config.ts'),
            'utf8'
          )
          if (enabled) {
            expect(config).toContain('cacheComponents: true')
            expect(config).toContain('partialPrefetching: true')
          } else {
            expect(config).not.toContain('cacheComponents:')
            expect(config).not.toContain('partialPrefetching:')
          }
        })
      }
    )
  })
}
