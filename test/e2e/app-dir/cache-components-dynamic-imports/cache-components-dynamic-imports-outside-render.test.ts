import { registerBundledAsyncImportTests } from './cache-components-dynamic-imports.util'

// @force-gate dev
describe('async imports in cacheComponents', () => {
  registerBundledAsyncImportTests('outside-render')
})
