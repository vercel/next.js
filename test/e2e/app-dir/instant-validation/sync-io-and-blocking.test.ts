import { runInstantValidationTests } from './harness.util'
import {
  registerBlockingLayoutTests,
  registerSyncIoTests,
} from './sync-io-and-blocking.util'

// @force-gate !deploy
describe('instant validation', () => {
  runInstantValidationTests((ctx) => {
    registerSyncIoTests(ctx)
    if (!ctx.isNextDev) {
      registerBlockingLayoutTests(ctx)
    }
  })
})
