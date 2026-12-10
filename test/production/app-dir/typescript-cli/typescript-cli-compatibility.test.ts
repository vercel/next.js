import { nextTestSetup } from 'e2e-utils'

const apiConfig = `module.exports = {
  experimental: { useTypeScriptCli: false },
  typescript: { tsconfigPath: 'tsconfig.build.json' },
}
`

describe('TypeScript CLI backend', () => {
  // This suite controls the local build lifecycle directly, which deployment tests cannot reproduce.
  // @force-gate !deploy
  describe('TypeScript 7 with the CLI disabled', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      skipStart: true,
      dependencies: {
        typescript: '7.0.2',
      },
    })

    it('fails with actionable API compatibility guidance', async () => {
      await next.patchFile('next.config.js', apiConfig)

      const result = await next.build()

      expect(result.exitCode).toBe(1)
      expect(result.cliOutput).toContain(
        'TypeScript 7.0.2 does not provide the compiler API required by Next.js'
      )
      expect(result.cliOutput).toContain(
        'Set experimental.useTypeScriptCli back to true'
      )
      expect(result.cliOutput).toContain('install TypeScript 6 instead')
    })
  })

  // This suite controls the local build lifecycle directly, which deployment tests cannot reproduce.
  // @force-gate !deploy
  describe('TypeScript 6', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      skipStart: true,
      dependencies: {
        typescript: '6.0.2',
      },
    })

    it('uses the same project-local tsc entry point', async () => {
      const result = await next.build()

      expect(result.exitCode).toBe(0)
      expect(await next.hasFile('.next/cache/.tsbuildinfo')).toBe(true)
    })
  })

  // This suite controls the local build lifecycle directly, which deployment tests cannot reproduce.
  // @force-gate !deploy
  describe('TypeScript 6 npm alias', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      skipStart: true,
      dependencies: {
        typescript: 'npm:@typescript/typescript6@6.0.1',
      },
    })

    it('builds with the versioned tsc6 entry point', async () => {
      const result = await next.build()

      expect(result.exitCode).toBe(0)
      expect(result.cliOutput).not.toContain(
        'do not have the required package(s) installed'
      )
      expect(await next.hasFile('.next/cache/.tsbuildinfo')).toBe(true)
    })
  })
})
