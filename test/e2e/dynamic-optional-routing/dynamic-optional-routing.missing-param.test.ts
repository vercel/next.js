import { runBuildValidationTests } from './test-utils'

runBuildValidationTests([
  {
    name: 'when param is not explicitly defined',
    page: 'pages/invalid/[[...slug]].js',
    fixture: 'missing-param.js',
    message:
      'A required parameter (slug) was not provided as an array received undefined in getStaticPaths for /invalid/[[...slug]]',
  },
])
