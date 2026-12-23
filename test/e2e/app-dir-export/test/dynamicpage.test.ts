import { runTests } from './utils'

// These cases patch fixture files and manually run local builds.
// @force-gate !deploy
describe('app dir - with output export - dynamic api route', () => {
  describe.each<{ dynamicPage: string; expectedErrMsg?: string }>([
    { dynamicPage: 'undefined' },
    { dynamicPage: "'error'" },
  ])(
    'should work in prod with dynamicPage $dynamicPage',
    ({ dynamicPage, expectedErrMsg }) => {
      runTests({ dynamicPage, expectedErrMsg })
    }
  )
})
