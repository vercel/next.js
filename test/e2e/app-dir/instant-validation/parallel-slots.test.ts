import { runParallelSlotTests } from './parallel-slots.util'

// @force-gate !deploy
describe('instant validation - parallel slot configs', () => {
  runParallelSlotTests('config')
})
