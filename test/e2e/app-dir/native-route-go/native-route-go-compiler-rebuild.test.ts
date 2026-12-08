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

// Vercel provisions Go only when the adapter is enabled.
// @force-gate dev && turbopack && (!vercel || adapter)
describe('native-route-go', () => {
  const { next, data } = setupNativeGoRouteTest(__dirname)

  const route = 'app/(group)/native/[id]/route.go'
  const helper = 'app/(group)/native/[id]/helper.go'
  const asset = 'app/(group)/native/[id]/assets/message.txt'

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
    await next.patchFile(path, source.replace('package main', 'package route'))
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
