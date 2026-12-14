import { runInstrumentationRouterTest } from '../instrumentation-router-test-utils'

// TODO(deploy-test-completion): Re-enable this suite in deploy mode.
// It likely asserts local CLI or runtime output that deploy tests do not expose.
// @force-gate !deploy
describe('instrumentation app src/', () => {
  runInstrumentationRouterTest(__dirname, {
    app: true,
    src: true,
    pathname: '/app/param/rsc-fetch',
    text: 'Page',
  })
})
