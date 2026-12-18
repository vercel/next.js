import {
  setupTsconfigVerifier,
  strictRouteTypes,
} from './tsconfig-verifier.utils'

// This suite controls the local build lifecycle directly, which deployment tests cannot reproduce.
// @force-gate !deploy
describe('tsconfig.json verifier', () => {
  const next = setupTsconfigVerifier()

  it('allows you to set target mode', async () => {
    expect(await next.hasFile('tsconfig.json')).toBe(false)

    await next.patchFile(
      'tsconfig.json',
      `{ "compilerOptions": { "target": "es2022" } }`
    )
    const { exitCode, cliOutput } = await next.build()
    expect(cliOutput).not.toContain('target')
    expect(exitCode).toBe(0)

    if (strictRouteTypes) {
      expect(await next.readFile('tsconfig.json')).toMatchInlineSnapshot(`
         "{
           "compilerOptions": {
             "target": "es2022",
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
             "target": "es2022",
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

  it('allows you to set node16 module mode', async () => {
    expect(await next.hasFile('tsconfig.json')).toBe(false)

    await next.patchFile(
      'tsconfig.json',
      `{ "compilerOptions": { "esModuleInterop": false, "module": "node16", "moduleResolution": "node16" } }`
    )
    const { exitCode, cliOutput } = await next.build()
    expect(cliOutput).not.toContain('moduleResolution')
    expect(exitCode).toBe(0)

    if (strictRouteTypes) {
      expect(await next.readFile('tsconfig.json')).toMatchInlineSnapshot(`
         "{
           "compilerOptions": {
             "esModuleInterop": true,
             "module": "node16",
             "moduleResolution": "node16",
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
             "esModuleInterop": true,
             "module": "node16",
             "moduleResolution": "node16",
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

  it('allows you to set verbatimModuleSyntax true without adding isolatedModules', async () => {
    expect(await next.hasFile('tsconfig.json')).toBe(false)

    await next.patchFile(
      'tsconfig.json',
      `{ "compilerOptions": { "verbatimModuleSyntax": true } }`
    )
    const { exitCode, cliOutput } = await next.build()
    expect(cliOutput).not.toContain('isolatedModules')
    expect(exitCode).toBe(0)

    if (strictRouteTypes) {
      expect(await next.readFile('tsconfig.json')).toMatchInlineSnapshot(`
         "{
           "compilerOptions": {
             "verbatimModuleSyntax": true,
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
             "verbatimModuleSyntax": true,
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

  // TODO: Enable this test when repo has upgraded to TypeScript 5.4. Currently tested as E2E: tsconfig-module-preserve
  it.skip('allows you to skip moduleResolution, esModuleInterop and resolveJsonModule when using "module: preserve"', async () => {
    expect(await next.hasFile('tsconfig.json')).toBe(false)

    await next.patchFile(
      'tsconfig.json',
      `{ "compilerOptions": { "module": "preserve" } }`
    )
    const { exitCode, cliOutput } = await next.build()
    expect(cliOutput).not.toContain('moduleResolution')
    expect(cliOutput).not.toContain('esModuleInterop')
    expect(cliOutput).not.toContain('resolveJsonModule')
    expect(exitCode).toBe(0)

    if (strictRouteTypes) {
      expect(await next.readFile('tsconfig.json')).toMatchInlineSnapshot()
    } else {
      expect(await next.readFile('tsconfig.json')).toMatchInlineSnapshot()
    }
  })
})
