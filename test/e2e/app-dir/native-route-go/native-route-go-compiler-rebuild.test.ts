import { retry } from 'next-test-utils'
import { promises as fs } from 'fs'
import { join } from 'path'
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
})
