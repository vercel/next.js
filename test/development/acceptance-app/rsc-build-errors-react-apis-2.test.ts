import {
  registerInvalidReactApiTests,
  runRscBuildErrorsTests,
} from './rsc-build-errors.util'

const invalidReactServerApis = [
  'useLayoutEffect',
  'useReducer',
  'useRef',
  'useState',
]

runRscBuildErrorsTests((ctx) => {
  registerInvalidReactApiTests(ctx, 'react', invalidReactServerApis)
})
