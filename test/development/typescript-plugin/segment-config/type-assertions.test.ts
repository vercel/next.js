import type { PluginLanguageService } from '../test-utils'

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getPluginLanguageService } from '../test-utils'

const fixturesDir = join(__dirname, 'app/type-assertions')

describe('typescript-plugin - segment-config - type assertions', () => {
  let languageService: PluginLanguageService

  beforeAll(() => {
    languageService = getPluginLanguageService(__dirname)
  })

  function getDiagnostics(file: string) {
    return languageService
      .getSemanticDiagnostics(join(fixturesDir, file))
      .map(({ code, messageText }) => ({ code, messageText }))
  }

  it('accepts valid values with a type assertion', () => {
    expect(getDiagnostics('valid/page.tsx')).toEqual([])
  })

  it('rejects what `next build` rejects', () => {
    expect(getDiagnostics('invalid/page.tsx')).toMatchInlineSnapshot(`
     [
       {
         "code": 71003,
         "messageText": """foo"" is not a valid value for the "dynamic" option.",
       },
       {
         "code": 71003,
         "messageText": """60"" is not a valid value for the "revalidate" option.",
       },
       {
         "code": 71003,
         "messageText": ""'auto' as const" is not a valid value for the "fetchCache" option. The configuration must be statically analyzable.",
       },
       {
         "code": 71003,
         "messageText": ""('nodejs' as const)" is not a valid value for the "runtime" option. The configuration must be statically analyzable.",
       },
     ]
    `)
  })

  it('shows option docs when hovering a value with a type assertion', () => {
    const file = join(fixturesDir, 'valid/page.tsx')
    const position = readFileSync(file, 'utf8').indexOf("'force-static'") + 1
    const quickInfo = languageService.getQuickInfoAtPosition(file, position)

    expect(
      quickInfo?.documentation?.map((part) => part.text).join('')
    ).toContain('This forces caching of all fetches')
  })
})
