import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import execa from 'execa'
import path from 'path'
import fs from 'fs'
import ts from 'typescript'

describe('typed-routes-link-typecheck', () => {
  const { next, skipped } = nextTestSetup({
    files: __dirname,
    skipDeployment: true,
  })

  if (skipped) {
    return
  }

  it('validates typed routes without duplicating auto-import completions', async () => {
    const $ = await next.render$('/')
    expect($('p').text()).toBe('hello world')

    await retry(async () => {
      await next.readFile(`${next.distDir}/types/link.d.ts`)
    }, 10_000)

    await next.stop()
    try {
      const { stdout, stderr } = await execa('pnpm', ['tsc', '--noEmit'], {
        cwd: next.testDir,
        reject: false,
      })

      expect({ stdout, stderr }).toEqual({ stdout: '', stderr: '' })

      const configPath = ts.findConfigFile(
        next.testDir,
        ts.sys.fileExists,
        'tsconfig.json'
      )!
      const configFile = ts.readConfigFile(configPath, ts.sys.readFile)
      const parsed = ts.parseJsonConfigFileContent(
        configFile.config,
        ts.sys,
        path.dirname(configPath)
      )

      const probeFile = path.join(next.testDir, 'app', '__probe__.tsx')
      const expectations = [
        { name: 'usePathname', sources: ['next/navigation'] },
        { name: 'useSearchParams', sources: ['next/navigation'] },
        { name: 'notFound', sources: ['next/navigation'] },
        { name: 'permanentRedirect', sources: ['next/navigation'] },
        { name: 'useRouter', sources: ['next/navigation', 'next/router'] },
        { name: 'Link', sources: ['next/link'] },
        { name: 'useLinkStatus', sources: ['next/link'] },
        { name: 'Form', sources: ['next/form'] },
      ]

      let probeContent = ''
      let probeVersion = 1
      const host: ts.LanguageServiceHost = {
        getScriptFileNames: () =>
          Array.from(new Set([...parsed.fileNames, probeFile])),
        getScriptVersion: (f) =>
          path.resolve(f) === probeFile ? String(probeVersion) : '1',
        getScriptSnapshot: (fileName) => {
          if (path.resolve(fileName) === probeFile) {
            return ts.ScriptSnapshot.fromString(probeContent)
          }
          if (!fs.existsSync(fileName)) return undefined
          return ts.ScriptSnapshot.fromString(
            fs.readFileSync(fileName, 'utf8')
          )
        },
        getCurrentDirectory: () => next.testDir,
        getCompilationSettings: () => parsed.options,
        getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
        fileExists: ts.sys.fileExists,
        readFile: ts.sys.readFile,
        readDirectory: ts.sys.readDirectory,
        directoryExists: ts.sys.directoryExists,
        getDirectories: ts.sys.getDirectories,
      }

      const ls = ts.createLanguageService(host, ts.createDocumentRegistry())
      try {
        const preferences: ts.UserPreferences = {
          includeCompletionsForModuleExports: true,
          includeCompletionsWithInsertText: true,
          includeAutomaticOptionalChainCompletions: true,
          includeCompletionsForImportStatements: true,
          includePackageJsonAutoImports: 'auto',
        }

        for (const expected of expectations) {
          probeContent = `'use client'\n${expected.name}\n`
          probeVersion++
          const offset =
            probeContent.indexOf(expected.name) + expected.name.length
          const completions = ls.getCompletionsAtPosition(
            probeFile,
            offset,
            preferences
          )
          const matches = (completions?.entries || [])
            .filter((e) => e.name === expected.name)
            .map((e) => e.source || '')
            .sort()

          expect({ name: expected.name, matches }).toEqual({
            name: expected.name,
            matches: [...expected.sources].sort(),
          })
        }

        // Verify `redirect` does not gain a duplicate `next/navigation` entry
        probeContent = `'use client'\nredirect\n`
        probeVersion++
        const redirectMatches = (
          ls.getCompletionsAtPosition(
            probeFile,
            probeContent.indexOf('redirect') + 'redirect'.length,
            preferences
          )?.entries || []
        ).filter((e) => e.name === 'redirect')
        expect(
          redirectMatches.filter((e) => e.source === 'next/navigation')
        ).toHaveLength(1)

        // Verify type-position completion for `Route` from `next` is not duplicated
        probeContent = `type T = Route\n`
        probeVersion++
        const routeMatches = (
          ls.getCompletionsAtPosition(
            probeFile,
            probeContent.indexOf('Route') + 'Route'.length,
            preferences
          )?.entries || []
        )
          .filter((e) => e.name === 'Route')
          .map((e) => e.source || '')
        expect(routeMatches).toEqual(['next'])
      } finally {
        ls.dispose()
      }
    } finally {
      await next.start()
    }
  })
})
