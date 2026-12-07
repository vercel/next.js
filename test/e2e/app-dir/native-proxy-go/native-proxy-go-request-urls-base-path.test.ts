import { nextTestSetup } from 'e2e-utils'
import {
  expectProxyRequestURLs,
  requestURLVariants,
} from '../native-proxy-go.util'

// These cases rebuild several source variants and start adapter output locally.
// @force-gate turbopack && !deploy
describe.each([
  requestURLVariants.basePath,
  requestURLVariants.basePathAndSkipProxyUrlNormalize,
])('native-proxy-go request URLs with $name', (variant) => {
  const { next } = nextTestSetup({ files: __dirname, skipStart: true })

  // Executing a build-host binary is a self-hosted check.
  // This test builds Go, adapter, and TypeScript variants separately.
  // @force-gate start
  it(
    'passes proxy.go the same URLs as proxy.ts in next start and adapter builds',
    () => expectProxyRequestURLs(next, variant),
    240_000
  )
})
