import { nextTestSetup } from 'e2e-utils'
import stripAnsi from 'strip-ansi'

// These CLI checks mutate the fixture and run multiple build commands.
// @force-gate turbopack && !deploy
describe('native route diagnostics', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })
  it('highlights a legacy Go SDK import in route.go during a build', async () => {
    const file = 'app/(group)/native/[id]/route.go'
    const source = await next.readFile(file)
    await next.patchFile(
      file,
      source.replace('import (', 'import (\n\t_ "next/go/proxy"'),
      async () => {
        const result = await next.runCommand(['build', '--turbopack'], {
          env: {
            IS_WEBPACK_TEST: '',
            IS_TURBOPACK_TEST: '1',
            NEXT_RSPACK: '',
            NEXT_TEST_USE_RSPACK: '',
          },
        })
        expect(result.exitCode).not.toBe(0)
        const output = stripAnsi(result.cliOutput)
        expect(output).toContain(`${file}:4:4`)
        expect(output).toMatch(/\|\s*_ "next\/go\/proxy"/)
        expect(output).toContain(
          'Import `next/go/proxy` is no longer supported. Use `nextjs.org/go/proxy` instead.'
        )
      }
    )
  }, 240_000)

  it('reports each Go type error once with its own source frame in a build', async () => {
    const routes = await Promise.all(
      [
        ['app/(group)/native/[id]/route.go', 'missingNativeValue'],
        ['app/adapter-special/café a 100%/route.go', 'missingAdapterValue'],
      ].map(async ([file, name]) => {
        const source = await next.readFile(file)
        const invalidLine = `var _ = "préfix" + ${name}`
        return {
          file,
          name,
          source,
          invalidLine,
          line: source.trimEnd().split('\n').length + 2,
          column: Buffer.byteLength(invalidLine.split(name)[0]) + 1,
        }
      })
    )
    try {
      for (const { file, source, invalidLine } of routes) {
        await next.patchFile(file, `${source.trimEnd()}\n\n${invalidLine}\n`)
      }
      const result = await next.runCommand(['build', '--turbopack'], {
        env: {
          IS_WEBPACK_TEST: '',
          IS_TURBOPACK_TEST: '1',
          NEXT_RSPACK: '',
          NEXT_TEST_USE_RSPACK: '',
        },
      })
      expect(result.exitCode).not.toBe(0)
      const output = stripAnsi(result.cliOutput)
      for (const { file, name, invalidLine, line, column } of routes) {
        const title = `Go compiler error: undefined: ${name}`
        expect(output.split(title)).toHaveLength(2)
        expect(output).toContain(`${file}:${line}:${column}\nError: ${title}`)
        expect(output).toMatch(
          `> ${line} | ${invalidLine}\n${' '.repeat(String(line).length + 3)}|${' '.repeat(invalidLine.indexOf(name) + 1)}^`
        )
      }
      expect(output).not.toContain('# example.com/native-route')
      expect(output).not.toContain('turbopack-go-overlay-')
    } finally {
      for (const { file, source } of routes) {
        await next.patchFile(file, source)
      }
    }
  }, 240_000)
})
