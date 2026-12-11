import { runInstrumentationRouterTest } from '../instrumentation-router-test-utils'

// TODO(deploy-test-completion): Re-enable this suite in deploy mode.
// It likely asserts local CLI or runtime output that deploy tests do not expose.
// @force-gate !deploy
describe('instrumentation pages src/', () => {
  runInstrumentationRouterTest(__dirname, {
    app: false,
    src: true,
    pathname: '/pages/param/getServerSideProps',
    text: 'Page',
  })
})
