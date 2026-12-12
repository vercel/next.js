import { registerAdapterValidationCase } from '../native-route-go-adapter-validation.util'

// These CLI checks mutate the fixture and run multiple build commands.
// @force-gate turbopack && !deploy
describe('native route diagnostics', () => {
  registerAdapterValidationCase(
    __dirname,
    'normalization after percent decoding'
  )
})
