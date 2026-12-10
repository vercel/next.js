import { setupTsconfigVerifier } from './tsconfig-verifier.utils'

// This suite controls the local build lifecycle directly, which deployment tests cannot reproduce.
// @force-gate !deploy
describe('tsconfig.json verifier', () => {
  const next = setupTsconfigVerifier()

  it('allows you to set verbatimModuleSyntax true via extends without adding isolatedModules', async () => {
    expect(await next.hasFile('tsconfig.json')).toBe(false)
    expect(await next.hasFile('tsconfig.base.json')).toBe(false)

    await next.patchFile(
      'tsconfig.base.json',
      `{ 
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
           "**/*.mts",
           "**/*.ts",
           "**/*.tsx"
         ],
         "exclude": [
           "node_modules"
         ]
        }`
    )
    await next.patchFile(
      'tsconfig.json',
      `{ "extends": "./tsconfig.base.json" }`
    )
    const { exitCode, cliOutput } = await next.build()
    expect(cliOutput).not.toContain('isolatedModules')
    expect(exitCode).toBe(0)

    expect(await next.readFile('tsconfig.json')).toMatchInlineSnapshot(
      `"{ "extends": "./tsconfig.base.json" }"`
    )
  })

  it('allows you to extend another configuration file', async () => {
    expect(await next.hasFile('tsconfig.json')).toBe(false)
    expect(await next.hasFile('tsconfig.base.json')).toBe(false)

    await next.patchFile(
      'tsconfig.base.json',
      `
      {
        "compilerOptions": {
          "lib": [
            "dom",
            "dom.iterable",
            "esnext"
          ],
          "allowJs": true,
          "skipLibCheck": true,
          "strict": false,
          "forceConsistentCasingInFileNames": true,
          "noEmit": true,
          "incremental": true,
          "esModuleInterop": true,
          "module": "esnext",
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
          "**/*.mts",
          "**/*.ts",
          "**/*.tsx"
        ],
        "exclude": [
          "node_modules"
        ]
      }
      `
    )

    await next.patchFile(
      'tsconfig.json',
      `{ "extends": "./tsconfig.base.json" }`
    )

    const { exitCode, cliOutput } = await next.build()
    expect(cliOutput).not.toContain('moduleResolution')
    expect(exitCode).toBe(0)

    expect(await next.readFile('tsconfig.json')).toMatchInlineSnapshot(
      `"{ "extends": "./tsconfig.base.json" }"`
    )
  })

  it('creates compilerOptions when you extend another config', async () => {
    expect(await next.hasFile('tsconfig.json')).toBe(false)
    expect(await next.hasFile('tsconfig.base.json')).toBe(false)

    await next.patchFile(
      'tsconfig.base.json',
      `
      {
        "compilerOptions": {
          "lib": [
            "dom",
            "dom.iterable",
            "esnext"
          ],
          "allowJs": true,
          "skipLibCheck": true,
          "strict": false,
          "forceConsistentCasingInFileNames": true,
          "noEmit": true,
          "esModuleInterop": true,
          "module": "esnext",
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
          "**/*.mts",
          "**/*.ts",
          "**/*.tsx"
        ],
        "exclude": [
          "node_modules"
        ]
      }
      `
    )

    await next.patchFile(
      'tsconfig.json',
      `{ "extends": "./tsconfig.base.json" }`
    )

    const { exitCode, cliOutput } = await next.build()
    expect(cliOutput).not.toContain('moduleResolution')
    expect(exitCode).toBe(0)

    expect(await next.readFile('tsconfig.json')).toMatchInlineSnapshot(
      `"{ "extends": "./tsconfig.base.json" }"`
    )
  })
})
