import { FileRef, nextTestSetup } from 'e2e-utils'
import path from 'path'

const appDir = path.join(__dirname, 'app')

describe('next/jest manual mocks with tsconfig paths', () => {
  const { next } = nextTestSetup({
    files: new FileRef(appDir),
    dependencies: {
      jest: '29.7.0',
      'jest-environment-jsdom': '29.7.0',
      '@testing-library/react': '15.0.2',
      '@testing-library/jest-dom': '5.16.4',
    },
    packageJson: {
      scripts: {
        build:
          'node node_modules/jest/bin/jest.js --maxWorkers=2 tests/index.test.tsx tests/alias.test.tsx',
      },
    },
    installCommand: 'pnpm i',
    skipStart: true,
    buildCommand:
      'node node_modules/jest/bin/jest.js --maxWorkers=2 tests/index.test.tsx tests/alias.test.tsx',
  })

  it('resolves manual mocks and path aliases through Jest', async () => {
    const { exitCode, cliOutput } = await next.build()
    expect(exitCode).toBe(0)
    expect(cliOutput).toContain('PASS')
  })
})

describe('next/jest manual mocks without baseUrl or paths', () => {
  const { next } = nextTestSetup({
    files: new FileRef(path.join(__dirname, 'no-paths-app')),
    dependencies: {
      jest: '29.7.0',
    },
    packageJson: {
      scripts: {
        build:
          'node node_modules/jest/bin/jest.js --runInBand tests/index.test.ts',
      },
    },
    installCommand: 'pnpm i',
    skipStart: true,
    buildCommand:
      'node node_modules/jest/bin/jest.js --runInBand tests/index.test.ts',
  })

  it('does not rewrite bare imports from an implicit baseUrl', async () => {
    const { exitCode, cliOutput } = await next.build()
    expect(exitCode).toBe(0)
    expect(cliOutput).toContain('PASS')
  })
})
