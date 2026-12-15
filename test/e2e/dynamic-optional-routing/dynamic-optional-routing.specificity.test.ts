import { runBuildValidationTests } from './test-utils'

runBuildValidationTests([
  {
    name: 'when optional route has index.js at root',
    page: 'pages/index.js',
    fixture: 'dummy-page.js',
    message:
      /You cannot define a route with the same specificity as a optional catch-all route/,
  },
  {
    name: 'when optional route has same page at root',
    page: 'pages/nested.js',
    fixture: 'dummy-page.js',
    message:
      /You cannot define a route with the same specificity as a optional catch-all route/,
  },
])
