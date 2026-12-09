import { retry } from 'next-test-utils'
import { promises as fs } from 'fs'
import { join } from 'path'
import { setupNativeGoRouteTest } from '../native-route-go-utils'

// Vercel provisions Go only when the adapter is enabled.
// @force-gate dev && turbopack && (!vercel || adapter)
describe('native-route-go', () => {
  const { next, data } = setupNativeGoRouteTest(__dirname)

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
})
