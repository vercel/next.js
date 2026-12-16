import type { PluginLanguageService } from '../test-utils'

import { join } from 'node:path'
import { getPluginLanguageService } from '../test-utils'

const fixturesDir = join(__dirname, 'app')

describe('typescript-plugin - segment-config - destructured', () => {
  let languageService: PluginLanguageService

  beforeAll(() => {
    languageService = getPluginLanguageService(__dirname)
  })

  it('rejects a destructured route segment config', () => {
    const file = join(fixturesDir, 'destructured/page.tsx')
    const diagnostics = languageService
      .getSemanticDiagnostics(file)
      .map(({ code, messageText }) => ({ code, messageText }))

    expect(diagnostics).toMatchInlineSnapshot(`
     [
       {
         "code": 71012,
         "messageText": "Route segment config "dynamic" cannot be destructured. Use \`export const dynamic = ...\` instead.",
       },
     ]
    `)
  })

  it('accepts a destructured export that is not a route segment config', () => {
    const file = join(fixturesDir, 'destructured-other/page.tsx')
    const diagnostics = languageService
      .getSemanticDiagnostics(file)
      .map(({ code, messageText }) => ({ code, messageText }))

    expect(diagnostics).toEqual([])
  })
})
