import { isNextDev, nextTestSetup } from 'e2e-utils'
import {
  getRedboxSource,
  retry,
  waitForNoRedbox,
  waitForRedbox,
} from 'next-test-utils'
import { promises as fs } from 'fs'
import { join } from 'path'
import stripAnsi from 'strip-ansi'
import { setupNativeGoRouteTest } from '../native-route-go-utils'

if (isNextDev) {
  // Vercel provisions Go only when the adapter is enabled.
  // @force-gate turbopack && (!vercel || adapter)
  describe('native-route-go', () => {
    const { next, data } = setupNativeGoRouteTest(__dirname)

    const route = 'app/(group)/native/[id]/route.go'
    const helper = 'app/(group)/native/[id]/helper.go'
    const asset = 'app/(group)/native/[id]/assets/message.txt'

    it('warns about mixed Go modules while continuing to serve in development', async () => {
      const outputStart = next.cliOutput.length
      await next.patchFile(
        'app/methods/go.mod',
        'module example.com/nested-methods\n\ngo 1.24\n',
        async () => {
          const response = await next.fetch('/methods')
          expect(response.status).toBe(200)
          expect(await response.text()).toBe('GET')
          await retry(() => {
            const output = stripAnsi(next.cliOutput.slice(outputStart))
            expect(output).toContain('route.go fails production builds')
            expect(output).toContain('must belong to one Go module')
            expect(output).toContain('app/methods/go.mod')
            expect(output).toContain('./go.mod')
            expect(output).toContain('./app/adapter-static/route.go')
          })
        }
      )
    })
    it('warns about adapter-incompatible IDs while serving them in development', async () => {
      const outputStart = next.cliOutput.length
      try {
        await next.patchFile(
          'app/index/dev-warning/route.go',
          `package route

import "net/http"

func GET(w http.ResponseWriter, r *http.Request) {
\tw.Write([]byte("dev warning route"))
}
`
        )
        const response = await next.fetch('/index/dev-warning')
        expect(response.status).toBe(200)
        expect(await response.text()).toBe('dev warning route')
        await retry(() => {
          const output = stripAnsi(next.cliOutput.slice(outputStart))
          expect(output).toContain(
            'route.go cannot be selected in adapter deployments'
          )
          expect(output).toContain('reads /index/dev-warning as /dev-warning')
          expect(output).toContain('Rename the folder')
        })
      } finally {
        await next.deleteFile('app/index')
      }
    })
    it('reports conflicting Go and TS handlers from Rust and recovers', async () => {
      const path = 'app/(group)/native/[id]/route.ts'
      const goPath = 'app/(group)/native/[id]/route.go'
      const goSource = await next.readFile(goPath)
      try {
        await next.patchFile(
          path,
          'export function GET() { return new Response("conflict") }'
        )
        // Recreate route.go so filesystems that list entries in creation order
        // list it after route.ts. The result must not depend on that order.
        await next.deleteFile(goPath)
        await next.patchFile(goPath, goSource)
        await retry(async () => {
          const response = await next.fetch('/native/example')
          expect(response.status).toBe(500)
          expect(await response.text()).toContain(
            'Conflicting App Router handlers'
          )
        }, 30_000)
      } finally {
        await next.deleteFile(path)
      }
      await retry(async () => {
        expect((await data()).id).toBe('example')
      }, 30_000)
    })
    it('reports the disabled Go experiment from Rust and recovers when enabled', async () => {
      const config = await next.readFile('next.config.ts')
      try {
        await next.stop()
        await next.patchFile(
          'next.config.ts',
          config.replace('goRoutes: true', 'goRoutes: false')
        )
        await next.start({ env: { TURBOPACK_GO: '/missing-go-toolchain' } })
        expect((await next.fetch('/native/disabled')).status).toBe(500)
        expect(next.cliOutput).toContain(
          'route.go requires experimental.goRoutes: true'
        )
      } finally {
        await next.stop()
        await next.patchFile('next.config.ts', config)
        await next.start()
      }
      expect((await data()).id).toBe('example')
    })
    it('repairs ordinary JS route errors alongside native routes', async () => {
      const source = await next.readFile('app/js/route.ts')
      try {
        await next.patchFile('app/js/route.ts', 'export function GET( {')
        expect((await next.fetch('/js')).status).toBe(500)
      } finally {
        await next.patchFile('app/js/route.ts', source)
      }
      await retry(async () => {
        const response = await next.fetch('/js')
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ language: 'js' })
      })
    })

    it('rebuilds the dispatch table and Allow header when method declarations change', async () => {
      const path = 'app/methods/route.go'
      const source = await next.readFile(path)
      try {
        await next.patchFile(
          path,
          source.replace('func DELETE(', 'func deleted(')
        )
        await retry(async () => {
          expect(
            (await next.fetch('/methods', { method: 'DELETE' })).status
          ).toBe(405)
          const options = await next.fetch('/methods', { method: 'OPTIONS' })
          expect(options.status).toBe(204)
          expect(options.headers.get('allow')).toBe(
            'GET, HEAD, OPTIONS, PATCH, POST, PUT'
          )
        })
      } finally {
        await next.patchFile(path, source)
      }
      await retry(async () => {
        const response = await next.fetch('/methods', { method: 'DELETE' })
        expect(response.status).toBe(200)
        expect(await response.text()).toBe('DELETE')
        const options = await next.fetch('/methods', { method: 'OPTIONS' })
        expect(options.headers.get('allow')).toBe(
          'DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT'
        )
      })
    })
    it('rebuilds route, siblings, transitive imports and embeds, and repairs compiler errors', async () => {
      const initial = await data()
      await next.patchFile(helper, (s) => s.replace('sibling-v1', 'sibling-v2'))
      await retry(async () => {
        const current = await data()
        expect(current.sibling).toBe('sibling-v2')
        expect(current.pid).not.toBe(initial.pid)
      })
      await retry(async () => {
        expect(() => process.kill(initial.pid, 0)).toThrow()
      })
      await fs.writeFile(
        join(next.testDir, helper),
        (await next.readFile(helper)).replace('sibling-v2', 'sibling-immediate')
      )
      // No watcher-settling delay: the first request must ensure current inputs.
      expect((await data()).sibling).toBe('sibling-immediate')
      await next.patchFile('internal/deep/message.go', (s) =>
        s.replace('transitive-v1', 'transitive-v2')
      )
      await retry(async () => {
        expect((await data()).dependency).toBe('transitive-v2')
      })
      await next.patchFile(asset, 'embedded-v2')
      await retry(async () => {
        expect((await data()).embedded).toBe('embedded-v2')
      })
      await next.patchFile('app/(group)/native/[id]/assets/extra.txt', 'extra')
      await retry(async () => {
        expect((await data()).assetCount).toBe(2)
      })
      await next.deleteFile('app/(group)/native/[id]/assets/extra.txt')
      await retry(async () => {
        expect((await data()).assetCount).toBe(1)
      })
      const original = await next.readFile(route)
      await next.patchFile(
        route,
        original.replace('func GET', 'invalid syntax\nfunc GET')
      )
      await retry(async () => {
        expect((await next.fetch('/native/error')).status).toBe(500)
      })
      expect(next.cliOutput).toContain('route.go')
      await next.patchFile(route, original)
      await retry(async () => {
        expect((await data()).id).toBe('example')
      })
    })
    it('shows a Go syntax error at the source location and clears it after a fix', async () => {
      await data()
      const browser = await next.browser('/')
      const source = await next.readFile(route)
      const invalidLine = 'var brokenGoRoute = )'
      const lines = source.trimEnd().split('\n')
      const line = lines.length + 2
      const column = invalidLine.indexOf(')') + 1
      const outputStart = next.cliOutput.length

      await next.patchFile(
        route,
        `${lines.join('\n')}\n\n${invalidLine}\n`,
        async () => {
          expect((await next.fetch('/native/error')).status).toBe(500)
          await waitForRedbox(browser)
          const frame = await getRedboxSource(browser)
          expect(frame).toContain(`${route} (${line}:${column})`)
          expect(frame).toContain('Go compiler error: syntax error')
          expect(frame).toContain(`> ${line} | ${invalidLine}`)
          expect(stripAnsi(next.cliOutput.slice(outputStart))).toContain(
            `${route}:${line}:${column}`
          )
        }
      )

      await retry(async () => {
        expect((await data()).id).toBe('example')
      })
      await waitForNoRedbox(browser)
    })
    it('rejects package main and recovers after the package is renamed', async () => {
      const path = 'app/package-main/route.go'
      const source =
        'package main\nimport "net/http"\nfunc GET(w http.ResponseWriter, r *http.Request) { w.Write([]byte("renamed")) }\n'
      const outputStart = next.cliOutput.length
      await next.patchFile(path, source)
      await retry(async () => {
        expect((await next.fetch('/package-main')).status).toBe(500)
        expect(next.cliOutput.slice(outputStart)).toContain(
          'route.go must not use `package main`'
        )
      }, 30_000)
      await next.patchFile(
        path,
        source.replace('package main', 'package route')
      )
      await retry(async () => {
        expect(await next.render('/package-main')).toBe('renamed')
      })
      await next.deleteFile(path)
    })
    it('repairs a first compilation failure and survives a persistent cache restart', async () => {
      const path = 'app/first-error/route.go'
      const source =
        'package route\nimport "net/http"\nfunc GET(w http.ResponseWriter, r *http.Request) { w.Write([]byte("first-repaired")) }\n'
      const outputStart = next.cliOutput.length
      await next.patchFile(path, source + '\ninvalid syntax\n')
      // A newly added route enters the polling route table asynchronously.
      await retry(async () => {
        expect((await next.fetch('/first-error')).status).toBe(500)
        const output = next.cliOutput.slice(outputStart)
        expect(output).toContain('app/first-error/route.go')
        expect(output).toContain('syntax error')
      }, 30_000)
      await next.patchFile(path, source)
      await retry(async () => {
        expect(await next.render('/first-error')).toBe('first-repaired')
      })
      const before = await data()
      await next.stop()
      try {
        const entries = await fs.readdir(
          join(next.testDir, next.distDir, 'cache', 'turbopack'),
          { recursive: true, withFileTypes: true }
        )
        let cacheSize = 0
        for (const entry of entries) {
          if (entry.isFile()) {
            cacheSize += (
              await fs.stat(join(entry.parentPath ?? entry.path, entry.name))
            ).size
          }
        }
        expect(cacheSize).toBeGreaterThan(0)
      } finally {
        await next.start()
      }
      expect((await data()).id).toBe('example')
      expect(await next.render('/first-error')).toBe('first-repaired')
      expect(() => process.kill(before.pid, 0)).toThrow()
      // Discovery must register watchers again after restoring persistent compiler output.
      await next.patchFile(
        path,
        source.replace('first-repaired', 'after-restart')
      )
      await retry(async () => {
        expect(await next.render('/first-error')).toBe('after-restart')
      })
      await next.patchFile(path, source + '\ninvalid syntax\n')
      await retry(async () => {
        expect((await next.fetch('/first-error')).status).toBe(500)
      })
      await next.patchFile(path, source)
      await retry(async () => {
        expect(await next.render('/first-error')).toBe('first-repaired')
      })
      await next.deleteFile(path)
    })
    it('caches startup errors and repairs them after an edit', async () => {
      const path = 'app/startup/route.go'
      const source =
        'package route\nimport "net/http"\nfunc init() { panic("startup-fixture-error") }\nfunc GET(w http.ResponseWriter, r *http.Request) { w.Write([]byte("recovered")) }\n'
      await next.patchFile(path, source)
      // Route-table discovery can lag behind creation of the source file.
      await retry(async () => {
        expect((await next.fetch('/startup')).status).toBe(500)
      }, 30_000)
      const failures = () =>
        (next.cliOutput.match(/panic: startup-fixture-error/g) || []).length
      expect(failures()).toBe(1)
      expect((await next.fetch('/startup')).status).toBe(500)
      expect(failures()).toBe(1)
      await next.patchFile(
        path,
        source.replace('func init() { panic("startup-fixture-error") }', '')
      )
      await retry(async () => {
        expect(await next.render('/startup')).toBe('recovered')
      })
    })
  })
}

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
