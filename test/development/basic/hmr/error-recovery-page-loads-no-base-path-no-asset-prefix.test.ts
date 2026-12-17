import { runErrorRecoveryPageLoadsHmrTest } from './run-error-recovery-hmr-test.util'

const nextConfig = { basePath: '', assetPrefix: '' }

// Webpack and Rspack run these cases in the original trace fixture.
// @force-gate turbopack
describe(`HMR - Error Recovery, nextConfig: ${JSON.stringify(nextConfig)}`, () => {
  runErrorRecoveryPageLoadsHmrTest(nextConfig)
})
