import { runBuildValidationTests } from './test-utils'

runBuildValidationTests([
  {
    name: 'when mixed with regular catch-all',
    page: 'pages/nested/[...param].js',
    fixture: 'dummy-page.js',
    message: /You cannot use both .+ at the same level/,
  },
  {
    name: 'when optional but no catch-all',
    page: 'pages/invalid/[[param]].js',
    fixture: 'dummy-page.js',
    message: /Optional route parameters are not yet supported/,
  },
])
