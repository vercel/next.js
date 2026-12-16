import { runLocaleTests } from '../i18n-support/shared'
import { setupI18nBasePathFixture } from './test-utils'

// Deploy mode exclusion: This suite starts an HTTP server on a local port and
// patches that port into next.config.js, which a deployment can't reach.
// @force-gate !deploy
describe('i18n Support basePath', () => {
  const { ctx, start } = setupI18nBasePathFixture()
  beforeAll(start)
  // Share the production build across all locale tests. In dev the
  // independent groups run in separate files.
  runLocaleTests(ctx, ctx.isDev ? 'locale-selection' : undefined)
})
