import { retry } from 'next-test-utils'
import { setupNativeGoRouteTest } from '../native-route-go-utils'

// Vercel provisions Go only when the adapter is enabled.
// @force-gate dev && turbopack && (!vercel || adapter)
describe('native-route-go', () => {
  const { next } = setupNativeGoRouteTest(__dirname)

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
