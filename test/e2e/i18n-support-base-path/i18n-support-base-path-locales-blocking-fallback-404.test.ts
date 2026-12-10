import { runLocaleTests } from '../i18n-support/shared'
import { setupI18nBasePathFixture } from './test-utils'

// @force-gate dev
describe('i18n Support basePath', () => {
  const { ctx, start } = setupI18nBasePathFixture()
  beforeAll(start)
  runLocaleTests(ctx, 'blocking-fallback-404')
})
