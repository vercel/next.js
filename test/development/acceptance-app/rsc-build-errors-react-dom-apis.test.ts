import {
  registerInvalidReactApiTests,
  runRscBuildErrorsTests,
} from './rsc-build-errors.util'

const invalidReactDomServerApis = [
  'flushSync',
  'unstable_batchedUpdates',
  'useFormStatus',
  'useFormState',
]

runRscBuildErrorsTests((ctx) => {
  registerInvalidReactApiTests(ctx, 'react-dom', invalidReactDomServerApis)
})
