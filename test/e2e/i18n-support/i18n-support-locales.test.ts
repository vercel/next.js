import { runLocaleTests } from './shared'
import { setupI18nFixture } from '../i18n-support-test-utils'

// This fixture rewrites requests to an HTTP server on a local port.
// @force-gate !deploy
describe('i18n Support', () => {
  const { ctx, start } = setupI18nFixture()
  beforeAll(start)
  // Share the production build across all locale tests. In dev the
  // independent groups run in separate files.
  runLocaleTests(ctx, ctx.isDev ? 'locale-selection' : undefined)
})
