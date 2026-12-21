import { runHttpAccessFallbackPrerenderTests } from './http-access-fallback-prerender.util'

// These tests inspect diagnostics from a local production debug build.
// @force-gate start
describe('Cache Components HTTP Access Fallback Prerender', () => {
  runHttpAccessFallbackPrerenderTests('debug')
})
