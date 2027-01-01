import { testUnavailableAPIs } from '../param-matching-generator-errors.util'

describe('param-matching-generator-errors', () => {
  testUnavailableAPIs([
    ['connection', 'connection()'],
    ['prefetch', 'prefetch()'],
    ['navigation', 'navigation()'],
  ])
})
