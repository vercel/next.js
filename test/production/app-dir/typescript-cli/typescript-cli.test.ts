import { nextTestSetup } from 'e2e-utils'

const defaultConfig = `module.exports = {
  typescript: { tsconfigPath: 'tsconfig.build.json' },
}
`

const typeError = `export const invalidValue: number = 'not a number'
`

describe('TypeScript CLI backend', () => {
  // This suite controls the local build lifecycle directly, which deployment tests cannot reproduce.
  // @force-gate !deploy
  describe('TypeScript 7', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      skipStart: true,
      dependencies: {
        typescript: '7.0.2',
      },
    })

    let originalTsConfig: string

    beforeAll(async () => {
      originalTsConfig = await next.readFile('tsconfig.build.json')
    })

    afterEach(async () => {
      await next.patchFile('next.config.js', defaultConfig)
      await next.patchFile('tsconfig.build.json', originalTsConfig)
      await next.deleteFile('next.config.ts')
      await next.deleteFile('tsconfig.json')
      await next.deleteFile('tsconfig.build')
      await next.deleteFile('extended')
      await next.deleteFile('src/type-error.ts').catch(() => {})
      await next.deleteFile('src/type-error.test.ts').catch(() => {})
      await next.deleteFile('.next/cache/.tsbuildinfo').catch(() => {})
    })

    it('builds with the native CLI, a custom tsconfig, and inherited paths', async () => {
      const result = await next.build({
        env: { NEXT_TELEMETRY_DEBUG: '1' },
      })

      expect(result.exitCode).toBe(0)
      expect(result.cliOutput).toContain('NEXT_TYPE_CHECK_COMPLETED')
      expect(result.cliOutput).toContain('"typeCheckMode": "typescript-cli"')
      expect(result.cliOutput).not.toContain('"inputFilesCount"')
      expect(result.cliOutput).not.toContain('"totalFilesCount"')
      expect(await next.hasFile('typescript-cli.test.ts')).toBe(true)
      expect(await next.hasFile('.next/cache/.tsbuildinfo')).toBe(true)
    })

    it('loads next.config.ts and type checks with unusual extended configs', async () => {
      await next.deleteFile('next.config.js')
      // Importing through the alias checks that `paths` is inherited.
      await next.patchFile(
        'next.config.ts',
        `import { message } from '@fixture/message'

export default { env: { MESSAGE: message } }
`
      )
      // There is also a directory with this name.
      await next.patchFile(
        'tsconfig.json',
        JSON.stringify({ extends: './tsconfig.build' })
      )
      await next.patchFile('tsconfig.build/file.txt', '')
      await next.patchFile(
        'tsconfig.build.json',
        JSON.stringify({
          ...JSON.parse(originalTsConfig),
          extends: [
            './config/tsconfig.paths.json',
            './extended/empty.json',
            './extended/comments.json',
          ],
          compilerOptions: {
            incremental: true,
            // Turbopack doesn't read `paths` from an array of extended configs.
            paths: { '@fixture/*': ['./src/*'] },
          },
        })
      )
      await next.patchFile('extended/empty.json', '')
      await next.patchFile('extended/comments.json', '// Only a comment\n')

      const result = await next.build()

      expect(result.exitCode).toBe(0)
      expect(await next.hasFile('.next/cache/.tsbuildinfo')).toBe(true)
    })

    it('prints raw TypeScript CLI diagnostics', async () => {
      await next.patchFile('src/type-error.ts', typeError)

      const result = await next.build()

      expect(result.exitCode).toBe(1)
      expect(result.cliOutput).toContain('src/type-error.ts')
      expect(result.cliOutput).toContain('error TS2322')
      expect(result.cliOutput).toContain(
        "Type 'string' is not assignable to type 'number'"
      )
    })

    it('does not create incremental state when incremental is disabled', async () => {
      await next.patchFile(
        'tsconfig.build.json',
        originalTsConfig.replace('"incremental": true', '"incremental": false')
      )

      const result = await next.build()

      expect(result.exitCode).toBe(0)
      expect(await next.hasFile('.next/cache/.tsbuildinfo')).toBe(false)
    })

    it('reports a composite project that disables incremental', async () => {
      await next.patchFile(
        'tsconfig.build.json',
        originalTsConfig.replace(
          '"incremental": true',
          '"incremental": false, "composite": true'
        )
      )

      const result = await next.build()

      expect(result.exitCode).toBe(1)
      expect(result.cliOutput).toContain('error TS6379')
    })

    it('honors typescript.ignoreBuildErrors', async () => {
      await next.patchFile('src/type-error.ts', typeError)
      await next.patchFile(
        'next.config.js',
        `module.exports = {
  typescript: {
    ignoreBuildErrors: true,
    tsconfigPath: 'tsconfig.build.json',
  },
}
`
      )

      const result = await next.build()

      expect(result.exitCode).toBe(0)
      expect(result.cliOutput).toContain('Skipping validation of types')
    })

    it('checks the complete project with --debug-build-paths', async () => {
      // Test files are not in --debug-build-paths and are skipped by the
      // TypeScript API checker, but the CLI checks them.
      await next.patchFile('src/type-error.test.ts', typeError)

      const result = await next.build({
        args: ['--debug-build-paths', 'app/page.tsx'],
      })

      expect(result.exitCode).toBe(1)
      expect(result.cliOutput).toContain(
        '`experimental.useTypeScriptCli` checks the complete TypeScript project; `--debug-build-paths` does not limit type checking.'
      )
      expect(result.cliOutput).toContain('src/type-error.test.ts')
      expect(result.cliOutput).toContain('error TS2322')
    })
  })
})
