import { isToolUIPart } from 'ai'
import { hasModuleFactory } from '../../../../__helpers__/module-factories.js'

// Reproduces the client bundle of an app that only imports `isToolUIPart` from `ai`. The fixture
// mirrors the shape of the published package (rolldown chunks, class expressions, aliased export
// lists), see the comments in the fixture files.

it('keeps the imported function working', () => {
  expect(isToolUIPart({ type: 'tool-getWeather' })).toBe(true)
  expect(isToolUIPart({ type: 'dynamic-tool' })).toBe(true)
  expect(isToolUIPart({ type: 'text' })).toBe(false)
})

it('only bundles the chunk that defines the imported function', () => {
  expect(hasModuleFactory('node_modules/ai/dist/ui-runtime.js')).toBe(true)

  // `ui-runtime` only uses these from functions and classes that `isToolUIPart` doesn't use.
  expect(hasModuleFactory('node_modules/ai/dist/core.js')).toBe(false)
  expect(hasModuleFactory('node_modules/ai/dist/helpers.js')).toBe(false)
  expect(hasModuleFactory('node_modules/@ai-sdk/gateway/dist/index.js')).toBe(
    false
  )
  expect(hasModuleFactory('node_modules/@vercel/oidc/index.js')).toBe(false)
  expect(globalThis.__aiSdkOidcLoaded).toBeUndefined()
})
