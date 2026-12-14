import { runCacheComponentsErrorsTests } from './shared.util'
import { registerMetadataAndViewportTests } from './metadata-and-viewport.util'

process.env.__NEXT_PARTIAL_PREFETCHING = 'true'

// This variant runs local builds with --debug-prerender.
// @force-gate start
describe('Cache Components Errors', () => {
  runCacheComponentsErrorsTests(registerMetadataAndViewportTests, 'debug')
})
