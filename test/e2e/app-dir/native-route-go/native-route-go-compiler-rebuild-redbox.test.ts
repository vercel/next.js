import {
  getRedboxSource,
  retry,
  waitForNoRedbox,
  waitForRedbox,
} from 'next-test-utils'
import stripAnsi from 'strip-ansi'
import { setupNativeGoRouteTest } from '../native-route-go-utils'

// Vercel provisions Go only when the adapter is enabled.
// @force-gate dev && turbopack && (!vercel || adapter)
describe('native-route-go', () => {
  const { next, data } = setupNativeGoRouteTest(__dirname)

  const route = 'app/(group)/native/[id]/route.go'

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
})
