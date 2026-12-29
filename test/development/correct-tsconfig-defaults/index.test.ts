import { nextTestSetup } from 'e2e-utils'
import { check, retry } from 'next-test-utils'

describe('correct tsconfig.json defaults', () => {
  const { next } = nextTestSetup({
    files: {
      'pages/index.tsx': 'export default function Page() {}',
    },
    skipStart: true,
    dependencies: {
      '@types/react': 'latest',
    },
  })

  it('should add `moduleResolution` when generating tsconfig.json in dev', async () => {
    try {
      expect(
        await next.readFile('tsconfig.json').catch(() => false)
      ).toBeFalse()

      await next.start()

      let content: string
      // wait for tsconfig to be written
      await check(async () => {
        content = await next.readFile('tsconfig.json')
        return content && content !== '{}' ? 'ready' : 'retry'
      }, 'ready')

      const tsconfig = JSON.parse(content)
      expect(next.cliOutput).not.toContain('moduleResolution')

      expect(tsconfig.compilerOptions).toEqual(
        expect.objectContaining({ moduleResolution: 'bundler' })
      )
    } finally {
      await next.stop()
    }
  })

  it('should not warn for `moduleResolution` when already present and valid', async () => {
    try {
      expect(
        await next.readFile('tsconfig.json').catch(() => false)
      ).toBeTruthy()

      await next.start()

      const tsconfig = JSON.parse(await next.readFile('tsconfig.json'))

      expect(tsconfig.compilerOptions).toEqual(
        expect.objectContaining({ moduleResolution: 'bundler' })
      )
      expect(next.cliOutput).not.toContain('moduleResolution')
    } finally {
      await next.stop()
    }
  })
})

describe('correct tsconfig.json defaults with TypeScript 7', () => {
  const { next } = nextTestSetup({
    files: {
      'app/layout.tsx': `
        import type { ReactNode } from 'react'
        export default function RootLayout({ children }: { children: ReactNode }) {
          return (
            <html lang="en">
              <body>{children}</body>
            </html>
          )
        }
      `,
      'app/page.tsx': `
        export default function Page() {
          return <main>TypeScript 7 tsconfig check</main>
        }
      `,
      'tsconfig.json': JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2017',
            lib: ['dom', 'dom.iterable', 'esnext'],
            allowJs: true,
            skipLibCheck: true,
            strict: true,
            noEmit: true,
            module: 'esnext',
            moduleResolution: 'bundler',
            resolveJsonModule: true,
            isolatedModules: true,
            jsx: 'react-jsx',
            incremental: true,
            plugins: [{ name: 'next' }],
          },
          include: [
            'next-env.d.ts',
            '**/*.ts',
            '**/*.tsx',
            '.next/types/**/*.ts',
            '.next/dev/types/**/*.ts',
          ],
          exclude: ['node_modules'],
        },
        null,
        2
      ),
    },
    dependencies: {
      typescript: '7.0.2',
      '@types/react': 'latest',
      '@types/node': 'latest',
    },
  })

  it('should not reinsert deprecated esModuleInterop during dev startup', async () => {
    await retry(async () => {
      // Wait for verifyAndRunTypeScript to finish (writes next-env.d.ts right after writeConfigurationDefaults)
      expect(await next.hasFile('next-env.d.ts')).toBe(true)
    })

    const tsconfig = JSON.parse(await next.readFile('tsconfig.json'))
    expect(tsconfig.compilerOptions.esModuleInterop).toBeUndefined()
    expect(next.cliOutput).not.toContain('esModuleInterop')
  })
})
