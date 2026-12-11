import { runLocaleTests } from './shared'
import { setupI18nFixture } from '../i18n-support-test-utils'

// @force-gate dev
describe('i18n Support', () => {
  const { ctx, start } = setupI18nFixture()
  beforeAll(start)
  runLocaleTests(ctx, 'blocking-fallback-404')
})
