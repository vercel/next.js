import { isToolUIPart } from 'ai'
import { hasModuleFactory } from '../../../__helpers__/module-factories.js'

it('keeps the imported UI guard working', () => {
  expect(isToolUIPart({ type: 'tool-getWeather' })).toBe(true)
  expect(isToolUIPart({ type: 'dynamic-tool' })).toBe(true)
  expect(isToolUIPart({ type: 'text' })).toBe(false)
})

// Reproduces the ai-sdk tree shaking problem: `ai` is a `"sideEffects": false`
// package whose entry is a pure barrel over split chunks. Importing a single
// export only evaluates the chunk that owns it, but Turbopack then follows
// every static import of that chunk, including the imports that only unused
// exports of the chunk use.
//
// TODO: none of the modules below should be in the bundle. `isToolUIPart` uses
// none of them; with inner graph tree shaking the unused exports of the
// evaluated chunk would stop keeping their imports alive, and the bundle would
// stop at the `ui-runtime` chunk.
it('follows the static imports of the evaluated chunk', () => {
  // `isToolUIPart` is exported from the `ui-runtime` chunk.
  expect(hasModuleFactory('node_modules/ai/dist/ui-runtime.js')).toBe(true)

  // `ui-runtime` statically imports the server-only `core` chunk and the
  // `helpers` chunk (because `convertToModelMessages`, `DirectChatTransport`,
  // `toUIMessageStream`, `resolveModel` and the retry helpers were grouped
  // into those chunks).
  expect(hasModuleFactory('node_modules/ai/dist/core.js')).toBe(true)
  expect(hasModuleFactory('node_modules/ai/dist/helpers.js')).toBe(true)

  // `helpers` statically imports `@ai-sdk/gateway`, whose `gateway-provider`
  // chunk runs a top-level `createGateway()` call and imports `@vercel/oidc`.
  expect(
    hasModuleFactory('node_modules/@ai-sdk/gateway/dist/gateway-provider.js')
  ).toBe(true)
  expect(hasModuleFactory('node_modules/@vercel/oidc/index.js')).toBe(true)
  expect(globalThis.__aiSdkOidcLoaded).toBe(true)
})
