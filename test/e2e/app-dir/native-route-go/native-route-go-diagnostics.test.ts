import { nextTestSetup } from 'e2e-utils'
import { promises as fs } from 'fs'
import { join } from 'path'
import stripAnsi from 'strip-ansi'

// These CLI checks mutate the fixture and run multiple build commands.
// @force-gate turbopack && !deploy
describe('native route diagnostics', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })
  it('reports Go routes without the experiment before invoking the compiler', async () => {
    const config = await next.readFile('next.config.ts')
    await next.patchFile(
      'next.config.ts',
      config.replace('goRoutes: true', 'goRoutes: false'),
      async () => {
        const result = await next.runCommand(['build', '--turbopack'], {
          env: {
            TURBOPACK_GO: '/missing-go-toolchain',
            IS_TURBOPACK_TEST: '1',
            IS_WEBPACK_TEST: '',
          },
        })
        expect(result.exitCode).not.toBe(0)
        expect(result.cliOutput).toContain(
          'route.go requires experimental.goRoutes: true'
        )
      }
    )
  })
  it('rejects static export output', async () => {
    await next.patchFile(
      'next.config.ts',
      (config) =>
        config!.replace('experimental:', "output: 'export',\n  experimental:"),
      async () => {
        const result = await next.runCommand(['build', '--turbopack'], {
          env: {
            TURBOPACK_GO: '/missing-go-toolchain',
            IS_TURBOPACK_TEST: '1',
            IS_WEBPACK_TEST: '',
          },
        })
        expect(result.exitCode).not.toBe(0)
        expect(result.cliOutput).toContain(
          '`route.go` and `proxy.go` do not support `output: "export"`'
        )
      }
    )
  })
  it('does not require Go or trace its runtime when no Go routes exist', async () => {
    const files = (
      await fs.readdir(join(next.testDir, 'app'), { recursive: true })
    ).filter((file) => file.endsWith('route.go'))
    try {
      for (const file of files) {
        await fs.rename(
          join(next.testDir, 'app', file),
          join(next.testDir, 'app', `${file}.disabled`)
        )
      }
      const result = await next.runCommand(['build', '--turbopack'], {
        env: {
          TURBOPACK_GO: '/missing-go-toolchain',
          IS_TURBOPACK_TEST: '1',
          IS_WEBPACK_TEST: '',
        },
      })
      if (result.exitCode !== 0) throw new Error(result.cliOutput)
      expect(result.exitCode).toBe(0)
      const trace = await next.readJSON('.next/next-server.js.nft.json')
      expect(
        trace.files.some((file: string) =>
          /native-route(?:\.external|-proxy)\.js$/.test(
            file.replace(/\\/g, '/')
          )
        )
      ).toBe(false)
    } finally {
      for (const file of files) {
        await fs.rename(
          join(next.testDir, 'app', `${file}.disabled`),
          join(next.testDir, 'app', file)
        )
      }
    }
  })
  it('reports unsupported native handlers when building with Webpack', async () => {
    const result = await next.runCommand(['build', '--webpack'], {
      env: {
        IS_TURBOPACK_TEST: '',
        IS_WEBPACK_TEST: '1',
        NEXT_RSPACK: '',
        NEXT_TEST_USE_RSPACK: '',
      },
    })
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout + result.stderr).toContain(
      'route.go requires Turbopack'
    )
  })
  it('rejects a named handler with an incompatible net/http signature', async () => {
    const path = 'app/methods/route.go'
    const source = await next.readFile(path)
    await next.patchFile(
      path,
      source.replace(
        'func GET(w http.ResponseWriter, r *http.Request)',
        'func GET(w http.ResponseWriter)'
      ),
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
        const output = result.stdout + result.stderr
        expect(output).toContain('cannot use GET')
        expect(output).toContain('http.HandlerFunc')
      }
    )
  })
  it('rejects routes from different Go modules with an actionable diagnostic', async () => {
    await next.patchFile(
      'app/methods/go.mod',
      'module example.com/nested-methods\n\ngo 1.24\n',
      async () => {
        const result = await next.runCommand(['build', '--turbopack'], {
          env: { IS_TURBOPACK_TEST: '1', IS_WEBPACK_TEST: '' },
        })
        expect(result.exitCode).not.toBe(0)
        const output = stripAnsi(result.cliOutput)
        expect(output).toContain('must belong to one Go module')
        expect(output).toContain('app/methods/go.mod')
        expect(output).toContain('./go.mod')
        expect(output).toContain('using a single go.mod at the project root')
      }
    )
  })
  it('rejects duplicate generated Go package aliases instead of replacing a handler', async () => {
    // These directories have the same sanitized name and truncated xxh3 hash
    // (86c6fa2a) in go_package_alias. Keep them literal so this exercises the
    // next-api collision diagnostic without mocking the compiler or hasher.
    const directories = [
      'app/(alias-collision)/a_a_a_a_a-a-a-a_a-a-a_a_a_a-a_a_a-a_a_a_a_a_a',
      'app/(alias-collision)/a-a_a_a-a_a-a_a-a_a-a-a-a_a_a-a-a-a_a_a_a_a_a',
    ]
    try {
      for (const directory of directories) {
        await next.patchFile(
          `${directory}/route.go`,
          'package route\n\nimport "net/http"\n\nfunc GET(w http.ResponseWriter, r *http.Request) {}\n'
        )
      }
      const result = await next.runCommand(['build', '--turbopack'], {
        env: { IS_TURBOPACK_TEST: '1', IS_WEBPACK_TEST: '' },
      })
      expect(result.exitCode).not.toBe(0)
      expect(result.cliOutput).toContain('map to the same Go package path')
      expect(result.cliOutput).toContain('86c6fa2a')
      expect(result.cliOutput).toContain('Rename one of the route directories')
      for (const directory of directories) {
        expect(result.cliOutput).toContain(directory)
      }
    } finally {
      await next.deleteFile('app/(alias-collision)')
    }
  })
  it('diagnoses conflicting Go and TS handlers', async () => {
    await next.patchFile(
      'app/(group)/native/[id]/route.ts',
      'export function GET() { return new Response("conflict") }'
    )
    const result = await next.runCommand(['build', '--turbopack'], {
      env: {
        IS_WEBPACK_TEST: '',
        IS_TURBOPACK_TEST: '1',
        NEXT_RSPACK: '',
        NEXT_TEST_USE_RSPACK: '',
      },
    })
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout + result.stderr).toContain(
      'Conflicting App Router handlers'
    )
  })
})
