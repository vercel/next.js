import { retry } from 'next-test-utils'
import { readFileSync } from 'fs'
import { join } from 'path'
import stripAnsi from 'strip-ansi'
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

  it('should prompt user for choice if directory name is absent', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'no-dir-name'
      const childProcess = createNextApp(
        [
          '--ts',
          '--app',
          '--eslint',
          '--no-src-dir',
          '--no-tailwind',
          '--no-import-alias',
          '--no-react-compiler',
          '--no-agents-md',
        ],
        {
          cwd,
        },
        nextTgzFilename
      )

      await new Promise<void>((resolve) => {
        childProcess.on('exit', async (exitCode) => {
          expect(exitCode).toBe(0)
          projectFilesShouldExist({
            cwd,
            projectName,
            files: ['package.json'],
          })
          resolve()
        })

        // enter project name
        childProcess.stdin.write(`${projectName}\n`)
      })

      const pkg = require(join(cwd, projectName, 'package.json'))
      expect(pkg.name).toBe(projectName)
    })
  })

  it('should offer the Ultracite presets after choosing Biome', async () => {
    await useTempDir(async (cwd) => {
      const projectName = 'ultracite-prompt'
      const childProcess = createNextApp(
        [projectName],
        { cwd },
        nextTgzFilename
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
      const down = '\u001b[B'
      const right = '\u001b[C'

      await answer(
        'Would you like to use the recommended Next.js defaults?',
        `${down}\n`
      )
      await answer('Would you like to use TypeScript?')
      await answer('Which linter would you like to use?', `${down}\n`)
      await answer('stricter Ultracite presets for Biome?', `${right}\n`)
      await answer('Would you like to use React Compiler?')
      await answer('Would you like to use Tailwind CSS?')
      await answer('Would you like your code inside a')
      await answer('Would you like to use Cache Components?')
      await answer('Would you like to customize the import alias')
      await answer('Would you like to include AGENTS.md')
      await answer('Would you like to help improve Next.js')
      expect(await exited).toBe(0)

      const biomeConfig = JSON.parse(
        readFileSync(join(cwd, projectName, 'biome.json'), 'utf8')
      )
      expect(biomeConfig.extends).toContain('ultracite/biome/next')
    })
  })
})
