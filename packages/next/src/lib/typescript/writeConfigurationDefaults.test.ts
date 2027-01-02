import { mkdtemp, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// oxlint-disable-next-line import-js/no-extraneous-dependencies
import ts from 'typescript'
// oxlint-disable-next-line import-js/no-extraneous-dependencies
import stripAnsi from 'strip-ansi'
import { writeConfigurationDefaults } from './writeConfigurationDefaults'

describe('writeConfigurationDefaults()', () => {
  let consoleLogSpy: jest.SpyInstance
  let distDir: string
  let hasAppDir: boolean
  let tmpDir: string
  let tsConfigPath: string
  let isFirstTimeSetup: boolean
  let hasPagesDir: boolean
  let experimentalStrictRouteTypes = true

  beforeEach(async () => {
    consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    distDir = '.next'
    tmpDir = await mkdtemp(join(tmpdir(), 'nextjs-test-'))
    tsConfigPath = join(tmpDir, 'tsconfig.json')
    isFirstTimeSetup = false
  })

  afterEach(() => {
    consoleLogSpy.mockRestore()
  })

  describe('appDir', () => {
    beforeEach(() => {
      hasAppDir = true
      hasPagesDir = false
    })

    it('applies suggested and mandatory defaults to existing tsconfig.json and logs them', async () => {
      await writeFile(tsConfigPath, JSON.stringify({ compilerOptions: {} }), {
        encoding: 'utf8',
      })

      await writeConfigurationDefaults(
        ts.version,
        tsConfigPath,
        isFirstTimeSetup,
        hasAppDir,
        distDir,
        hasPagesDir,
        experimentalStrictRouteTypes
      )

      const tsConfig = JSON.parse(
        await readFile(tsConfigPath, { encoding: 'utf8' })
      )

      expect(tsConfig).toMatchInlineSnapshot(`
       {
         "compilerOptions": {
           "allowJs": true,
           "esModuleInterop": true,
           "incremental": true,
           "isolatedModules": true,
           "jsx": "react-jsx",
           "lib": [
             "dom",
             "dom.iterable",
             "esnext",
           ],
           "module": "esnext",
           "moduleResolution": "bundler",
           "noEmit": true,
           "plugins": [
             {
               "name": "next",
             },
           ],
           "resolveJsonModule": true,
           "skipLibCheck": true,
           "target": "ES2017",
         },
         "exclude": [
           "node_modules",
         ],
         "include": [
           "next-env.d.ts",
           "**/*.mts",
           "**/*.ts",
           "**/*.tsx",
         ],
       }
      `)

      expect(stripAnsi(consoleLogSpy.mock.calls.flat().join('\n')))
        .toMatchInlineSnapshot(`
       "
         We detected TypeScript in your project and reconfigured your tsconfig.json file for you.
         The following suggested values were added to your tsconfig.json. These values can be changed to fit your project's needs:

         	- target was set to ES2017 (For top-level \`await\`. Note: Next.js only polyfills for the esmodules target.)
         	- lib was set to dom,dom.iterable,esnext
         	- allowJs was set to true
         	- skipLibCheck was set to true
         	- noEmit was set to true
         	- incremental was set to true
         	- include was set to ['next-env.d.ts', '**/*.mts', '**/*.ts', '**/*.tsx']
         	- plugins was updated to add { name: 'next' }
         	- exclude was set to ['node_modules']

         The following mandatory changes were made to your tsconfig.json:

         	- module was set to esnext (for dynamic import() support)
         	- esModuleInterop was set to true (requirement for SWC / babel)
         	- moduleResolution was set to bundler (to match modern bundler resolution)
         	- resolveJsonModule was set to true (to match webpack resolution)
         	- isolatedModules was set to true (requirement for SWC / Babel)
         	- jsx was set to react-jsx (next.js uses the React automatic runtime)
       "
      `)
    })

    it('does not warn about disabled strict mode if strict mode was already enabled', async () => {
      await writeFile(
        tsConfigPath,
        JSON.stringify({ compilerOptions: { strict: true } }),
        { encoding: 'utf8' }
      )

      await writeConfigurationDefaults(
        ts.version,
        tsConfigPath,
        isFirstTimeSetup,
        hasAppDir,
        distDir,
        hasPagesDir,
        experimentalStrictRouteTypes
      )

      expect(stripAnsi(consoleLogSpy.mock.calls.flat().join('\n'))).not.toMatch(
        'Strict-mode is set to false by default.'
      )
    })

    it('uses bundler moduleResolution for TypeScript 6+', async () => {
      await writeFile(tsConfigPath, JSON.stringify({ compilerOptions: {} }), {
        encoding: 'utf8',
      })

      await writeConfigurationDefaults(
        '6.0.0',
        tsConfigPath,
        isFirstTimeSetup,
        hasAppDir,
        distDir,
        hasPagesDir,
        experimentalStrictRouteTypes
      )

      const tsConfig = JSON.parse(
        await readFile(tsConfigPath, { encoding: 'utf8' })
      )

      expect(tsConfig.compilerOptions.moduleResolution).toBe('bundler')
      expect(stripAnsi(consoleLogSpy.mock.calls.flat().join('\n'))).toContain(
        '- moduleResolution was set to bundler (to match modern bundler resolution)'
      )
    })

    it('does not insert deprecated esModuleInterop for TypeScript 7+', async () => {
      await writeFile(
        tsConfigPath,
        JSON.stringify({ compilerOptions: { module: 'esnext' } }),
        { encoding: 'utf8' }
      )

      await writeConfigurationDefaults(
        '7.1.2',
        tsConfigPath,
        isFirstTimeSetup,
        hasAppDir,
        distDir,
        hasPagesDir,
        experimentalStrictRouteTypes
      )

      const tsConfig = JSON.parse(
        await readFile(tsConfigPath, { encoding: 'utf8' })
      )

      expect(tsConfig.compilerOptions.esModuleInterop).toBeUndefined()
      expect(
        stripAnsi(consoleLogSpy.mock.calls.flat().join('\n'))
      ).not.toContain('esModuleInterop')
    })

    it('does not rewrite an already-valid TypeScript 7 tsconfig without esModuleInterop', async () => {
      const initialConfig =
        JSON.stringify(
          {
            compilerOptions: {
              target: 'ES2017',
              lib: ['dom', 'dom.iterable', 'esnext'],
              allowJs: true,
              skipLibCheck: true,
              strict: true,
              noEmit: true,
              module: 'esnext',
              moduleResolution: 'bundler',
              resolveJsonModule: true,
              isolatedModules: true,
              jsx: 'react-jsx',
              incremental: true,
              plugins: [{ name: 'next' }],
            },
            include: ['next-env.d.ts', '**/*.ts', '**/*.tsx'],
            exclude: ['node_modules'],
          },
          null,
          2
        ) + '\n'

      await writeFile(tsConfigPath, initialConfig, { encoding: 'utf8' })

      await writeConfigurationDefaults(
        '7.0.0-dev.20260701',
        tsConfigPath,
        isFirstTimeSetup,
        hasAppDir,
        distDir,
        hasPagesDir,
        experimentalStrictRouteTypes
      )

      expect(await readFile(tsConfigPath, { encoding: 'utf8' })).toBe(
        initialConfig
      )
      expect(consoleLogSpy).not.toHaveBeenCalled()
    })

    it('does not inject strictNullChecks when strict is explicitly false with both pages and app', async () => {
      await writeFile(
        tsConfigPath,
        JSON.stringify({ compilerOptions: { strict: false } }),
        { encoding: 'utf8' }
      )

      await writeConfigurationDefaults(
        ts.version,
        tsConfigPath,
        isFirstTimeSetup,
        true,
        distDir,
        true,
        experimentalStrictRouteTypes
      )

      const tsConfig = JSON.parse(
        await readFile(tsConfigPath, { encoding: 'utf8' })
      )

      expect(tsConfig.compilerOptions.strict).toBe(false)
      expect(tsConfig.compilerOptions.strictNullChecks).toBeUndefined()
    })

    it('still sets strictNullChecks when strict is omitted with both pages and app', async () => {
      await writeFile(tsConfigPath, JSON.stringify({ compilerOptions: {} }), {
        encoding: 'utf8',
      })

      await writeConfigurationDefaults(
        '5.9.3',
        tsConfigPath,
        isFirstTimeSetup,
        true,
        distDir,
        true,
        experimentalStrictRouteTypes
      )

      const tsConfig = JSON.parse(
        await readFile(tsConfigPath, { encoding: 'utf8' })
      )

      expect(tsConfig.compilerOptions.strict).toBe(false)
      expect(tsConfig.compilerOptions.strictNullChecks).toBe(true)
    })

    it.each(['6.0.2', '7.0.2'])(
      'leaves an omitted strict to the TypeScript %s default',
      async (typescriptVersion) => {
        await writeFile(tsConfigPath, JSON.stringify({ compilerOptions: {} }), {
          encoding: 'utf8',
        })

        await writeConfigurationDefaults(
          typescriptVersion,
          tsConfigPath,
          isFirstTimeSetup,
          true,
          distDir,
          true,
          experimentalStrictRouteTypes
        )

        const tsConfig = JSON.parse(
          await readFile(tsConfigPath, { encoding: 'utf8' })
        )

        expect(tsConfig.compilerOptions.strict).toBeUndefined()
        expect(tsConfig.compilerOptions.strictNullChecks).toBeUndefined()
        expect(
          stripAnsi(consoleLogSpy.mock.calls.flat().join('\n'))
        ).not.toMatch('Strict-mode')
      }
    )

    it('writes strict: false into an omitted strict on TypeScript 5', async () => {
      await writeFile(tsConfigPath, JSON.stringify({ compilerOptions: {} }), {
        encoding: 'utf8',
      })

      await writeConfigurationDefaults(
        '5.9.3',
        tsConfigPath,
        isFirstTimeSetup,
        hasAppDir,
        distDir,
        hasPagesDir,
        experimentalStrictRouteTypes
      )

      const tsConfig = JSON.parse(
        await readFile(tsConfigPath, { encoding: 'utf8' })
      )

      expect(tsConfig.compilerOptions.strict).toBe(false)
    })

    it('still writes strict: false when it creates the tsconfig.json', async () => {
      await writeConfigurationDefaults(
        '6.0.2',
        tsConfigPath,
        true,
        hasAppDir,
        distDir,
        hasPagesDir,
        experimentalStrictRouteTypes
      )

      const tsConfig = JSON.parse(
        await readFile(tsConfigPath, { encoding: 'utf8' })
      )

      expect(tsConfig.compilerOptions.strict).toBe(false)
    })

    describe('with tsconfig extends', () => {
      let tsConfigBasePath: string
      let nextAppTypes: string

      beforeEach(() => {
        tsConfigBasePath = join(tmpDir, 'tsconfig.base.json')
        nextAppTypes = `${distDir}/types/**/*.ts`
      })

      it('should not change tsconfig with extends', async () => {
        const include = ['**/*.ts', '**/*.tsx', nextAppTypes, '**/*.mts']
        const content = { extends: './tsconfig.base.json' }
        const baseContent = { include }

        await writeFile(tsConfigPath, JSON.stringify(content, null, 2))
        await writeFile(tsConfigBasePath, JSON.stringify(baseContent, null, 2))

        await expect(
          writeConfigurationDefaults(
            ts.version,
            tsConfigPath,
            isFirstTimeSetup,
            hasAppDir,
            distDir,
            hasPagesDir,
            experimentalStrictRouteTypes
          )
        ).resolves.not.toThrow()

        const output = await readFile(tsConfigPath, 'utf-8')
        const parsed = JSON.parse(output)

        expect(parsed.include).toBeUndefined()
        expect(parsed).toStrictEqual({
          extends: './tsconfig.base.json',
        })
      })
    })
  })
})
