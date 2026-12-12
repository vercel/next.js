import { registerParamMatchingEnsureStaticErrors } from '../param-matching-ensure-static-errors-test-utils'

// These apps deliberately reject configuration or static validation and cannot
// be deployed. Build each real route in isolation.
// @force-gate !deploy
describe('param-matching-ensure-static-errors', () => {
  registerParamMatchingEnsureStaticErrors('matching-modes')
})
