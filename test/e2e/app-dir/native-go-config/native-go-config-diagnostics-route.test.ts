import {
  routeDurationDiagnostics,
  testGoConfigDiagnostics,
} from '../native-go-config.util'

// These assertions intentionally fail builds before any app can be deployed.
// @force-gate turbopack && start
describe('static Go config diagnostics', () => {
  testGoConfigDiagnostics(routeDurationDiagnostics)
})
