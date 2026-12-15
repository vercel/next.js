import {
  setupRscBasic,
  registerRscModuleTests,
} from '../../e2e/app-dir/rsc-basic-modules'

describe('app dir - rsc basics', () => {
  registerRscModuleTests(setupRscBasic())
})
