import { retry } from 'next-test-utils'
import stripAnsi from 'strip-ansi'
import { setupNativeGoRouteTest } from '../native-route-go-utils'

// Vercel provisions Go only when the adapter is enabled.
// @force-gate dev && turbopack && (!vercel || adapter)
describe('native-route-go', () => {
  const { next, data } = setupNativeGoRouteTest(__dirname)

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
    // Compile the route first so it has a change subscription.
    expect((await data()).id).toBe('example')
    // The second round checks that an error that was fixed is printed again
    // when it comes back.
    for (let round = 0; round < 2; round++) {
      const outputStart = next.cliOutput.length
      try {
        await next.patchFile(
          path,
          'export function GET() { return new Response("conflict") }'
        )
        // Recreate route.go so filesystems that list entries in creation order
        // list it after route.ts. The result must not depend on that order.
        await next.deleteFile(goPath)
        await next.patchFile(goPath, goSource)
        // The route's change subscription stores the issue and prints it
        // before any request. A request that then fails on the stored issue
        // doesn't print it, so this is what makes the error visible.
        await retry(async () => {
          expect(next.cliOutput.slice(outputStart)).toContain(
            'Conflicting App Router handlers'
          )
        }, 30_000)
        // The conflict can be printed before the watcher sees route.go being
        // recreated, so retry until the request sees the final state.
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
    }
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
})
