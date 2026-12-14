import {
  registerInvalidReactApiTests,
  runRscBuildErrorsTests,
} from './rsc-build-errors.util'

const invalidReactServerApis = [
  'useSyncExternalStore',
  'useTransition',
  'useOptimistic',
  'useActionState',
]

runRscBuildErrorsTests((ctx) => {
  registerInvalidReactApiTests(ctx, 'react', invalidReactServerApis)
})
