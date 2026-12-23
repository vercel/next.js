import { registerSourceMapAnalysisTest } from './next-analyze-source-maps.util'

// Compares local build artifacts and invokes the Turbopack-only analyzer CLI.
// @force-gate !deploy && turbopack
describe('next analyze source maps', () => {
  registerSourceMapAnalysisTest('shallow')
})
