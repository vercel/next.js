import { RuleTester } from 'eslint'
import { rules } from '@next/eslint-plugin-next'
import tseslint from 'typescript-eslint'

const ruleName = 'no-invalid-cache-life'
const imports = "import { cacheLife } from 'next/cache';"
const error = {
  messageId: 'expiresFirst',
  data: { revalidate: '600', expire: '60' },
}

new RuleTester().run(ruleName, rules[ruleName], {
  valid: [
    ...[
      '{ revalidate: 60, expire: 600 }',
      '{ revalidate: 60, expire: 60 }',
      '{ revalidate: 600 }',
      '{ stale: 600, expire: 60 }',
      "'hours'",
      'profile',
      '{ revalidate: 600, expire: lifetime }',
      '{ revalidate: 600, expire: 60, ...overrides }',
      '{ revalidate: 600, expire: 60, [key]: 3600 }',
      '{ revalidate: 600, expire: 60, expire: 600 }',
      '{ revalidate: 600, expire: 60, get expire() { return 700 } }',
    ].map((arg) => `${imports} cacheLife(${arg})`),
    `import { cacheLife } from './cache'; cacheLife({ revalidate: 600, expire: 60 })`,
    `${imports} function local(cacheLife) { cacheLife({ revalidate: 600, expire: 60 }) }`,
  ],
  invalid: [
    {
      code: `${imports} cacheLife({ revalidate: 600, expire: 60 })`,
      errors: [error],
    },
    {
      code: `import { cacheLife as life } from 'next/cache'; life({ ...base, expire: 60, revalidate: 600 })`,
      errors: [error],
    },
    {
      code: `import * as cache from 'next/cache'; cache.cacheLife({ ['expire']: 60, revalidate: 600 })`,
      errors: [error],
    },
    {
      languageOptions: { parser: tseslint.parser },
      code: `${imports} cacheLife({ revalidate: 600, expire: 60 as const } as const)`,
      errors: [error],
    },
  ],
})
