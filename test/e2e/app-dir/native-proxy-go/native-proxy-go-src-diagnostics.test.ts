import { nextTestSetup } from 'e2e-utils'
import { join } from 'path'
import { expectProxyGoError, pagesRouterError } from '../native-proxy-go.util'

// @force-gate turbopack && !deploy
describe('native-proxy-go in src with Go route handlers', () => {
  const { next, isNextDev } = nextTestSetup({
    files: join(__dirname, 'src-fixture'),
    skipStart: true,
  })

  it('requires Proxy to be declared in proxy.go instead of a sibling', async () => {
    await next.stop()
    const proxy = await next.readFile('src/proxy.go')
    const helper = await next.readFile('src/proxy-handler.go')
    try {
      await next.patchFile('src/proxy.go', 'package proxy\n')
      await next.patchFile(
        'src/proxy-handler.go',
        helper +
          '\nfunc Proxy(w http.ResponseWriter, r *http.Request) { proxyHandler(w, r) }\n'
      )
      await expectProxyGoError(
        next,
        isNextDev,
        'proxy.go must declare func Proxy(http.ResponseWriter, *http.Request)'
      )
    } finally {
      await next.patchFile('src/proxy.go', proxy)
      await next.patchFile('src/proxy-handler.go', helper)
    }
  })

  it('rejects src/pages routes with src/proxy.go', async () => {
    await next.stop()
    await next.patchFile(
      'src/pages/legacy.tsx',
      'export default function Page() { return null }'
    )
    try {
      await expectProxyGoError(next, isNextDev, pagesRouterError)
    } finally {
      await next.deleteFile('src/pages/legacy.tsx')
    }
  })
})
