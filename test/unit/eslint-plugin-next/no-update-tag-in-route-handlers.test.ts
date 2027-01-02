import { RuleTester } from 'eslint'
import { rules } from '@next/eslint-plugin-next'

const ruleName = 'no-update-tag-in-route-handlers'
const code = `import { updateTag } from 'next/cache'; export async function POST() { updateTag('posts'); return Response.json({}) }`

new RuleTester().run(ruleName, rules[ruleName], {
  valid: [
    { code, filename: 'app/actions.ts' },
    { code, filename: 'app/subroute.ts' },
    {
      code: `import { revalidateTag } from 'next/cache'; export async function POST() { revalidateTag('posts', 'max'); return Response.json({}) }`,
      filename: 'app/api/posts/route.ts',
    },
    {
      code: `import { updateTag } from './cache'; export async function POST() { updateTag('posts') }`,
      filename: 'app/api/posts/route.ts',
    },
  ],
  invalid: [
    {
      code,
      filename: 'app/api/posts/route.ts',
      errors: [{ messageId: 'routeHandler' }],
    },
    {
      code: `import * as cache from 'next/cache'; export const DELETE = async () => { cache.updateTag('posts') }`,
      filename: 'route.js',
      errors: [{ messageId: 'routeHandler' }],
    },
  ],
})
