import { nextTestSetup } from 'e2e-utils'
import { join } from 'path'
import { startOrBuild } from '../native-proxy-go.util'

// @force-gate turbopack && !deploy
describe('native-proxy-go in src with Go route handlers', () => {
  const { next, isNextDev } = nextTestSetup({
    files: join(__dirname, 'src-fixture'),
    skipStart: true,
  })

  it('serves route.go alongside the Pages Router without proxy.go', async () => {
    await next.stop()
    const proxy = await next.readFile('src/proxy.go')
    await next.deleteFile('src/proxy.go')
    await next.patchFile(
      'src/pages/legacy.tsx',
      'export default function Page() { return <p>legacy page</p> }'
    )
    try {
      const { ok, output } = await startOrBuild(next, isNextDev, async () => {
        const native = await next.fetch('/native-proxy/native')
        const legacy = await next.fetch('/legacy')
        return (
          native.status === 200 &&
          (await native.text()) === 'native handler: ' &&
          (await legacy.text()).includes('legacy page')
        )
      })
      expect(output).not.toContain('Unable to compile')
      expect(ok).toBe(true)
      if (!isNextDev) {
        await next.start({ skipBuild: true })
        const native = await next.fetch('/native-proxy/native')
        expect(await native.text()).toBe('native handler: ')
        expect(await (await next.fetch('/legacy')).text()).toContain(
          'legacy page'
        )
        await next.stop()
      }
    } finally {
      await next.deleteFile('src/pages/legacy.tsx')
      await next.patchFile('src/proxy.go', proxy)
    }
  })
})
