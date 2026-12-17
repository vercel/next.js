import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import stripAnsi from 'strip-ansi'

const goRoute = `package main

import "net/http"

func GET(w http.ResponseWriter, r *http.Request) {
	w.Write([]byte("go"))
}
`

// Go routes are only built by Turbopack.
// @force-gate turbopack
describe('go-route-without-experiment', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: {
      // The experiment is disabled, so the Go compiler must never be invoked.
      TURBOPACK_GO: '/missing-go-toolchain',
    },
  })

  async function expectOk(pathname: string, text: string) {
    const res = await next.fetch(pathname)
    expect(res.status).toBe(200)
    expect(await res.text()).toContain(text)
  }

  it('recovers after a route.go is removed when a pages router route was requested', async () => {
    await expectOk('/', 'hello world')
    await expectOk('/legacy', 'legacy')
    const file = 'app/native/route.go'
    const outputStart = next.cliOutput.length
    try {
      await next.patchFile(file, goRoute)
      await retry(async () => {
        expect((await next.fetch('/native')).status).toBe(500)
        expect(stripAnsi(next.cliOutput.slice(outputStart))).toContain(
          'route.go requires experimental.goRoutes: true'
        )
      }, 30_000)
      // Compile the pages router route while the error exists. The error isn't
      // caused by it, so it must not keep the error after the fix.
      await next.fetch('/legacy')
    } finally {
      await next.deleteFile(file)
    }

    await retry(async () => {
      await expectOk('/', 'hello world')
      await expectOk('/legacy', 'legacy')
    }, 30_000)
  })
})
