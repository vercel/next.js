import { retry } from 'next-test-utils'
import { setupNativeGoRouteTest } from '../native-route-go-utils'

// Vercel provisions Go only when the adapter is enabled.
// @force-gate dev && turbopack && (!vercel || adapter)
describe('native-route-go', () => {
  const { next } = setupNativeGoRouteTest(__dirname)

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
})
