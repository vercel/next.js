import {
  registerInvalidReactApiTests,
  runRscBuildErrorsTests,
} from './rsc-build-errors.util'

const invalidReactServerApis = [
  'useDeferredValue',
  'useEffect',
  'useEffectEvent',
]

runRscBuildErrorsTests((ctx) => {
  registerInvalidReactApiTests(ctx, 'react', invalidReactServerApis)
})
