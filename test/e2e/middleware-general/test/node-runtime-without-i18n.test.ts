import { registerMiddlewareRuntimeTests } from './middleware-runtime-tests'

process.env.TEST_NODE_MIDDLEWARE = 'true'

describe('Middleware Runtime', () => {
  registerMiddlewareRuntimeTests({ i18n: false })
})
