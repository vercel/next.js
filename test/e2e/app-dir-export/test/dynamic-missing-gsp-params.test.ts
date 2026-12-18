import { runTests } from './utils'

// These cases patch fixture files and manually run local builds.
// @force-gate !deploy
describe('app dir - with output export - dynamic missing gsp', () => {
  describe('should error when generateStaticParams returns incomplete params', () => {
    runTests({
      dynamicPage: 'undefined',
      generateStaticParamsOpt: 'set wrong param',
      expectedErrMsg:
        'Page "/another/[slug]" returned incomplete params from "generateStaticParams()". With "output: export", every params object must include all dynamic route parameters. Missing: "slug". See more info here: https://nextjs.org/docs/messages/generate-static-params',
    })
  })

  describe('should error when one of the generated params is incomplete', () => {
    runTests({
      dynamicPage: 'undefined',
      generateStaticParamsOpt: 'set mixed params',
      expectedErrMsg:
        'Page "/another/[slug]" returned incomplete params from "generateStaticParams()". With "output: export", every params object must include all dynamic route parameters. Missing: "slug". See more info here: https://nextjs.org/docs/messages/generate-static-params',
    })
  })
})
