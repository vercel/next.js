import { runParallelSlotTests } from './parallel-slots.util'

// The production entry shares one compile across all parallel slot cases.
// @force-gate dev && !deploy
describe('instant validation - parallel slot configs', () => {
  runParallelSlotTests('conditional')
})
