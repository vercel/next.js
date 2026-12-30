import { testUnavailableAPIs } from '../param-matching-generator-errors.util'

describe('param-matching-generator-errors', () => {
  testUnavailableAPIs([
    ['cookies', 'cookies()'],
    ['headers', 'headers()'],
    ['draft-mode', 'draftMode()'],
  ])
})
