import {
  expectGoConfigFailureRecovery,
  goConfigFailures,
  setupNativeGoConfigDev,
} from '../native-go-config.util'

// Vercel provisions Go only when the adapter is enabled.
// @force-gate turbopack && (!vercel || adapter)
// @force-gate dev
describe('static Go config', () => {
  const next = setupNativeGoConfigDev()

  it.each([goConfigFailures.expandedMatcher])(
    'fails closed on initial $failure and restrictive → invalid → valid edits',
    (failure) => expectGoConfigFailureRecovery(next, failure),
    360_000
  )
})
