import { runTests } from './utils'

// These cases patch fixture files and manually run local builds.
// @force-gate !deploy
describe('app dir - with output export - dynamic missing gsp', () => {
  describe('should error when generateStaticParams returns a non-array', () => {
    runTests({
      dynamicPage: 'undefined',
      generateStaticParamsOpt: 'set non-array',
      expectedErrMsg:
        'Invalid value returned from generateStaticParams for "/another/[slug]". Expected an array, but received type object. See more info here: https://nextjs.org/docs/messages/generate-static-params',
    })
  })

  describe('should error when generateStaticParams returns a non-object entry', () => {
    runTests({
      dynamicPage: 'undefined',
      generateStaticParamsOpt: 'set invalid entry',
      expectedErrMsg:
        'Invalid value at index 0 returned from generateStaticParams for "/another/[slug]". Expected an object, but received type null. See more info here: https://nextjs.org/docs/messages/generate-static-params',
    })
  })

  describe('should error when generateStaticParams returns an empty array', () => {
    runTests({
      dynamicPage: 'undefined',
      generateStaticParamsOpt: 'set empty',
      expectedErrMsg:
        'Page "/another/[slug]" returned an empty array from "generateStaticParams()". With "output: export", at least one route must be generated. See more info here: https://nextjs.org/docs/messages/generate-static-params',
    })
  })
})
