import {
  setupTsconfigVerifier,
  strictRouteTypes,
} from './tsconfig-verifier.utils'

// This suite controls the local build lifecycle directly, which deployment tests cannot reproduce.
// @force-gate !deploy
describe('tsconfig.json verifier', () => {
  const next = setupTsconfigVerifier()

  it('allows you to set es2020 module mode', async () => {
    expect(await next.hasFile('tsconfig.json')).toBe(false)

    await next.patchFile(
      'tsconfig.json',
      `{ "compilerOptions": { "esModuleInterop": false, "module": "es2020" } }`
    )
    const { exitCode } = await next.build()
    expect(exitCode).toBe(0)

    if (strictRouteTypes) {
      expect(await next.readFile('tsconfig.json')).toMatchInlineSnapshot(`
         "{
           "compilerOptions": {
             "esModuleInterop": true,
             "module": "es2020",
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
             "module": "es2020",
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

  it('allows you to set node16 moduleResolution mode', async () => {
    expect(await next.hasFile('tsconfig.json')).toBe(false)

    await next.patchFile(
      'tsconfig.json',
      `{ "compilerOptions": { "esModuleInterop": false, "moduleResolution": "node16", "module": "node16" } }`
    )
    const { exitCode, cliOutput } = await next.build()
    expect(cliOutput).not.toContain('moduleResolution')
    expect(exitCode).toBe(0)

    if (strictRouteTypes) {
      expect(await next.readFile('tsconfig.json')).toMatchInlineSnapshot(`
         "{
           "compilerOptions": {
             "esModuleInterop": true,
             "moduleResolution": "node16",
             "module": "node16",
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
             "moduleResolution": "node16",
             "module": "node16",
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

  it('allows you to set bundler moduleResolution mode', async () => {
    expect(await next.hasFile('tsconfig.json')).toBe(false)

    await next.patchFile(
      'tsconfig.json',
      `{ "compilerOptions": { "esModuleInterop": false, "moduleResolution": "bundler" } }`
    )
    const { exitCode, cliOutput } = await next.build()
    expect(cliOutput).not.toContain('moduleResolution')
    expect(exitCode).toBe(0)

    if (strictRouteTypes) {
      expect(await next.readFile('tsconfig.json')).toMatchInlineSnapshot(`
         "{
           "compilerOptions": {
             "esModuleInterop": true,
             "moduleResolution": "bundler",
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
             "moduleResolution": "bundler",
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
})
