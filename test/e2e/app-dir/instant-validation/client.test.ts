import { runInstantValidationTests } from './harness.util'
import {
  registerClientComponentTests,
  registerClientErrorTests,
} from './client.util'

// @force-gate !deploy
describe('instant validation', () => {
  runInstantValidationTests((ctx) => {
    registerClientComponentTests(ctx)
    if (!ctx.isNextDev) {
      registerClientErrorTests(ctx)
    }
  })
})
