import { nextTestSetup } from 'e2e-utils'
import { execFileSync } from 'child_process'
import { rm } from 'fs/promises'
import path from 'path'

const layout = `
  export default function Layout({ children }) {
    return <html><body>{children}</body></html>
  }
`

describe('next experimental-check lint', () => {
  const { next } = nextTestSetup({
    files: {
      'app/layout.js': layout,
      'app/page.js': `
        'use client'
        import { useEffect, useState } from 'react'
        export default function Page() {
          const [n, setN] = useState(0)
          useEffect(() => {
            setN(n + 0)
            // eslint-disable-next-line react-hooks/exhaustive-deps
          }, [])
          var unused = 1
          // eslint-disable-next-line no-alert
          return <p onClick={() => alert(n)}>home</p>
        }
      `,
      'eslint.config.mjs': `
        import hooks from 'eslint-plugin-react-hooks'
        export default [{
          files: ['app/**/*.js'],
          plugins: { 'react-hooks': hooks },
          languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
          rules: {
            'react-hooks/exhaustive-deps': 'warn',
            'no-alert': 'warn',
            'no-var': 'error',
          },
        }]
      `,
    },
    dependencies: {
      eslint: '9.37.0',
      'eslint-plugin-react-hooks': '7.0.0',
    },
    skipStart: true,
  })

  it('lists what the linter of the project finds and what comments hide', async () => {
    const { code, cliOutput } = await next.runCommand([
      'experimental-check',
      'lint',
    ])

    expect(cliOutput).toMatch(
      /lint +1 error, a React or Next\.js rule turned off in 1 place in the whole project\./
    )
    expect(cliOutput).toContain('Error: app/page.js:10')
    expect(cliOutput).toContain('(no-var)')
    expect(cliOutput).toContain('Turned off in a comment: app/page.js:9')
    expect(cliOutput).toContain('(react-hooks/exhaustive-deps)')
    // Whether a project allows an alert is for the project to decide.
    expect(cliOutput).not.toContain('no-alert')
    expect(code).toBe(1)
    expect(await next.hasFile('.next/dev/cache/eslint/.cache')).toBe(true)
  })

  it('lints only the files changed in git in a default run', async () => {
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args],
        { cwd: next.testDir, stdio: 'ignore' }
      )
    const lint = async () => {
      const { stdout } = await next.runCommand([
        'experimental-check',
        '/',
        '--width',
        '390',
        '--json',
      ])
      return JSON.parse(stdout).lint
    }
    await next.patchFile('.gitignore', 'node_modules\n.next\n')
    git('init')
    try {
      git('add', '-A')
      git('-c', 'commit.gpgsign=false', 'commit', '-m', 'init', '--no-verify')
      await next.patchFile('README.md', 'Not linted')
      expect(await lint()).toMatchObject({
        status: 'checked',
        scope: 'changed',
        files: 0,
        errors: [],
      })

      await next.patchFile('app/[slug]/data.js', 'var changed = 1\n')
      const changed = await lint()
      expect(changed).toMatchObject({ scope: 'changed', files: 1 })
      expect(changed.errors).toEqual([
        expect.objectContaining({
          file: path.join('app', '[slug]', 'data.js'),
          rule: 'no-var',
        }),
      ])
    } finally {
      await rm(path.join(next.testDir, '.git'), {
        recursive: true,
        force: true,
      })
      await rm(path.join(next.testDir, 'app', '[slug]'), {
        recursive: true,
        force: true,
      })
    }
    expect(await lint()).toMatchObject({
      scope: 'project',
      errors: [expect.objectContaining({ file: path.join('app', 'page.js') })],
    })
  }, 240_000)

  it('leaves options about pages out of the command to run again', async () => {
    const { cliOutput } = await next.runCommand([
      'experimental-check',
      'lint',
      '--cookie',
      'session=1',
    ])

    expect(cliOutput).toMatch(
      /After fixing, run: next experimental-check lint\n/
    )
  })

  it('does not fail on a rule that a comment turned off', async () => {
    await next.patchFile(
      'app/page.js',
      (content) => content.replace('var unused = 1', ''),
      async () => {
        const { code, cliOutput } = await next.runCommand([
          'experimental-check',
          'lint',
        ])

        expect(cliOutput).toMatch(/WARNING +lint/)
        expect(code).toBe(0)
      }
    )
  })
})

describe('next experimental-check lint without ESLint', () => {
  const { next } = nextTestSetup({
    files: {
      'app/layout.js': layout,
      'app/page.js': 'export default () => <p>home</p>',
    },
    skipStart: true,
  })

  it('says that no ESLint was found, and not that there is no linter', async () => {
    const { code, cliOutput } = await next.runCommand([
      'experimental-check',
      'lint',
    ])

    expect(cliOutput).toContain(
      "Not checked: no ESLint setup was found. Run the project's own linter, if it has one."
    )
    expect(cliOutput).not.toContain('No errors or warnings')
    expect(code).toBe(0)
  })
})
