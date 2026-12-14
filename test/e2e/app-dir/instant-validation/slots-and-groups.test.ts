import { runInstantValidationTests } from './harness.util'
import {
  registerGroupDepthTests,
  registerParallelSlotTests,
  registerRouteGroupTests,
} from './slots-and-groups.util'

// @force-gate !deploy
describe('instant validation', () => {
  runInstantValidationTests((ctx) => {
    registerParallelSlotTests(ctx)
    if (!ctx.isNextDev) {
      registerRouteGroupTests(ctx)
      registerGroupDepthTests(ctx)
    }
  })
})
