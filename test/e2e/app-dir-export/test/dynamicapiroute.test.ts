import { runTests } from './utils'

// These cases patch fixture files and manually run local builds.
// @force-gate !deploy
describe('app dir - with output export - dynamic api route', () => {
  describe.each([
    {
      dynamicApiRoute: 'undefined',
      expectedErrMsg:
        'export const dynamic = "force-static"/export const revalidate not configured on route',
    },
    { dynamicApiRoute: "'error'" },
  ])(
    'should work in prod with dynamicApiRoute $dynamicApiRoute',
    ({ dynamicApiRoute, expectedErrMsg }) => {
      runTests({ dynamicApiRoute, expectedErrMsg })
    }
  )
})
