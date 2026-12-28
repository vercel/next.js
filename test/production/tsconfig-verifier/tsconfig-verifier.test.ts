import {
  setupTsconfigVerifier,
  strictRouteTypes,
} from './tsconfig-verifier.utils'

// This suite controls the local build lifecycle directly, which deployment tests cannot reproduce.
// @force-gate !deploy
describe('tsconfig.json verifier', () => {
  const next = setupTsconfigVerifier()

  it('Creates a default tsconfig.json when one is missing', async () => {
    expect(await next.hasFile('tsconfig.json')).toBe(false)
    const { exitCode } = await next.build()
    expect(exitCode).toBe(0)
    if (strictRouteTypes) {
      expect(await next.readFile('tsconfig.json')).toMatchInlineSnapshot(`
         "{
           "compilerOptions": {
             "target": "ES2017",
             "lib": [
               "dom",
               "dom.iterable",
               "esnext"
             ],
             "allowJs": true,
             "skipLibCheck": true,
             "strict": false,
             "noEmit": true,
             "incremental": true,
             "module": "esnext",
             "esModuleInterop": true,
             "moduleResolution": "bundler",
             "resolveJsonModule": true,
             "isolatedModules": true,
             "jsx": "react-jsx",
             "plugins": [
               {
                 "name": "next"
               }
             ],
             "strictNullChecks": true
           },
           "include": [
             "next-env.d.ts",
             "**/*.mts",
             "**/*.ts",
             "**/*.tsx"
           ],
           "exclude": [
             "node_modules"
           ]
         }
         "
        `)
    } else {
      expect(await next.readFile('tsconfig.json')).toMatchInlineSnapshot(`
         "{
           "compilerOptions": {
             "target": "ES2017",
             "lib": [
               "dom",
               "dom.iterable",
               "esnext"
             ],
             "allowJs": true,
             "skipLibCheck": true,
             "strict": false,
             "noEmit": true,
             "incremental": true,
             "module": "esnext",
             "esModuleInterop": true,
             "moduleResolution": "bundler",
             "resolveJsonModule": true,
             "isolatedModules": true,
             "jsx": "react-jsx",
             "plugins": [
               {
                 "name": "next"
               }
             ],
             "strictNullChecks": true
           },
           "include": [
             "next-env.d.ts",
             ".next/types/**/*.ts",
             ".next/dev/types/**/*.ts",
             "**/*.mts",
             "**/*.ts",
             "**/*.tsx"
           ],
           "exclude": [
             "node_modules"
           ]
         }
         "
        `)
    }
  })

  it('Works with an empty tsconfig.json (docs)', async () => {
    expect(await next.hasFile('tsconfig.json')).toBe(false)

    await next.patchFile('tsconfig.json', '')
    expect(await next.readFile('tsconfig.json')).toBe('')

    const { exitCode, cliOutput } = await next.build()
    expect(cliOutput).not.toContain('moduleResolution')
    expect(exitCode).toBe(0)

    if (strictRouteTypes) {
      expect(await next.readFile('tsconfig.json')).toMatchInlineSnapshot(`
         "{
           "compilerOptions": {
             "target": "ES2017",
             "lib": [
               "dom",
               "dom.iterable",
               "esnext"
             ],
             "allowJs": true,
             "skipLibCheck": true,
             "strict": false,
             "noEmit": true,
             "incremental": true,
             "module": "esnext",
             "esModuleInterop": true,
             "moduleResolution": "bundler",
             "resolveJsonModule": true,
             "isolatedModules": true,
             "jsx": "react-jsx",
             "plugins": [
               {
                 "name": "next"
               }
             ],
             "strictNullChecks": true
           },
           "include": [
             "next-env.d.ts",
             "**/*.mts",
             "**/*.ts",
             "**/*.tsx"
           ],
           "exclude": [
             "node_modules"
           ]
         }
         "
        `)
    } else {
      expect(await next.readFile('tsconfig.json')).toMatchInlineSnapshot(`
         "{
           "compilerOptions": {
             "target": "ES2017",
             "lib": [
               "dom",
               "dom.iterable",
               "esnext"
             ],
             "allowJs": true,
             "skipLibCheck": true,
             "strict": false,
             "noEmit": true,
             "incremental": true,
             "module": "esnext",
             "esModuleInterop": true,
             "moduleResolution": "bundler",
             "resolveJsonModule": true,
             "isolatedModules": true,
             "jsx": "react-jsx",
             "plugins": [
               {
                 "name": "next"
               }
             ],
             "strictNullChecks": true
           },
           "include": [
             "next-env.d.ts",
             ".next/types/**/*.ts",
             ".next/dev/types/**/*.ts",
             "**/*.mts",
             "**/*.ts",
             "**/*.tsx"
           ],
           "exclude": [
             "node_modules"
           ]
         }
         "
        `)
    }
  })

  it('Updates an existing tsconfig.json without losing comments', async () => {
    expect(await next.hasFile('tsconfig.json')).toBe(false)

    await next.patchFile(
      'tsconfig.json',
      `
      // top-level comment
      {
        // in-object comment 1
        "compilerOptions": {
          // in-object comment
          "esModuleInterop": false, // this should be true
          "module": "umd" // should not be umd
          // end-object comment
        }
        // in-object comment 2
      }
      // end comment
      `
    )
    const { exitCode } = await next.build()
    expect(exitCode).toBe(0)

    if (strictRouteTypes) {
      expect(await next.readFile('tsconfig.json')).toMatchInlineSnapshot(`
         "// top-level comment
         {
           // in-object comment 1
           "compilerOptions": {
             // in-object comment
             "esModuleInterop": true, // this should be true
             "module": "esnext" // should not be umd
             // end-object comment
             ,
             "target": "ES2017",
             "lib": [
               "dom",
               "dom.iterable",
               "esnext"
             ],
             "allowJs": true,
             "skipLibCheck": true,
             "strict": false,
             "noEmit": true,
             "incremental": true,
             "moduleResolution": "bundler",
             "resolveJsonModule": true,
             "isolatedModules": true,
             "jsx": "react-jsx",
             "plugins": [
               {
                 "name": "next"
               }
             ],
             "strictNullChecks": true
           }
           // in-object comment 2
           ,
           "include": [
             "next-env.d.ts",
             "**/*.mts",
             "**/*.ts",
             "**/*.tsx"
           ],
           "exclude": [
             "node_modules"
           ]
         }
         // end comment
         "
        `)
    } else {
      expect(await next.readFile('tsconfig.json')).toMatchInlineSnapshot(`
         "// top-level comment
         {
           // in-object comment 1
           "compilerOptions": {
             // in-object comment
             "esModuleInterop": true, // this should be true
             "module": "esnext" // should not be umd
             // end-object comment
             ,
             "target": "ES2017",
             "lib": [
               "dom",
               "dom.iterable",
               "esnext"
             ],
             "allowJs": true,
             "skipLibCheck": true,
             "strict": false,
             "noEmit": true,
             "incremental": true,
             "moduleResolution": "bundler",
             "resolveJsonModule": true,
             "isolatedModules": true,
             "jsx": "react-jsx",
             "plugins": [
               {
                 "name": "next"
               }
             ],
             "strictNullChecks": true
           }
           // in-object comment 2
           ,
           "include": [
             "next-env.d.ts",
             ".next/types/**/*.ts",
             ".next/dev/types/**/*.ts",
             "**/*.mts",
             "**/*.ts",
             "**/*.tsx"
           ],
           "exclude": [
             "node_modules"
           ]
         }
         // end comment
         "
        `)
    }
  })

  it('Does not inject strictNullChecks when strict is explicitly false', async () => {
    expect(await next.hasFile('tsconfig.json')).toBe(false)

    await next.patchFile(
      'tsconfig.json',
      JSON.stringify(
        {
          compilerOptions: {
            strict: false,
          },
        },
        null,
        2
      )
    )
    // Would fail TypeScript checking if Next.js injected `strictNullChecks: true`.
    await next.patchFile(
      'lib/non-strict.ts',
      `export const nonStrictValue: string = null\n`
    )

    try {
      const { exitCode } = await next.build()
      expect(exitCode).toBe(0)

      const tsConfig = JSON.parse(await next.readFile('tsconfig.json'))
      expect(tsConfig.compilerOptions.strict).toBe(false)
      expect(tsConfig.compilerOptions.strictNullChecks).toBeUndefined()
    } finally {
      await next.deleteFile('lib/non-strict.ts').catch(() => {})
    }
  })
})
