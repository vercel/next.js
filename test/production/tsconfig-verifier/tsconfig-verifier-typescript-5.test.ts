import {
  setupTsconfigVerifier,
  strictRouteTypes,
} from './tsconfig-verifier.utils'

// `module: commonjs` forces Next.js to emit `moduleResolution: node`, which
// TypeScript 6 deprecates (TS5107). Pin TypeScript 5.9 for this case until we
// stop emitting the deprecated resolution.
// This suite controls the local build lifecycle directly, which deployment tests cannot reproduce.
// @force-gate !deploy
describe('tsconfig.json verifier 5.x', () => {
  const next = setupTsconfigVerifier('5.9.3')

  it('allows you to set commonjs module mode', async () => {
    expect(await next.hasFile('tsconfig.json')).toBe(false)

    await next.patchFile(
      'tsconfig.json',
      `{ "compilerOptions": { "esModuleInterop": false, "module": "commonjs" } }`
    )
    const { exitCode } = await next.build()
    expect(exitCode).toBe(0)

    if (strictRouteTypes) {
      expect(await next.readFile('tsconfig.json')).toMatchInlineSnapshot(`
         "{
           "compilerOptions": {
             "esModuleInterop": true,
             "module": "commonjs",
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
             "moduleResolution": "node",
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
             "module": "commonjs",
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
             "moduleResolution": "node",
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
