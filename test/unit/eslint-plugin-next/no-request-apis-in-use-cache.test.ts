import { RuleTester } from 'eslint'
import { rules } from '@next/eslint-plugin-next'
import tseslint from 'typescript-eslint'

const ruleName = 'no-request-apis-in-use-cache'
const imports =
  "import { cookies, headers as readHeaders } from 'next/headers';"
const error = (name: string, directive: string) => ({
  messageId: 'requestInCache',
  data: { name, directive },
})

new RuleTester().run(ruleName, rules[ruleName], {
  valid: [
    `'use cache: my-own-thing'; ${imports} export async function load() { 'use cache: private'; return cookies() }`,
    `${imports} async function load() { return cookies() }`,
    `'use cache: private'; ${imports} export async function load() { return readHeaders() }`,
    `'use cache'; ${imports} export async function load() { 'use cache: private'; return cookies() }`,
    `'use cache'; ${imports} export async function load() { 'use server'; return cookies() }`,
    `'use cache'; ${imports} async function helper() { return cookies() } export async function load() { return 1 }`,
    `${imports} async function load() { 'use cache'; return async () => cookies() }`,
    `${imports} async function load(cookies) { 'use cache'; return cookies() }`,
    `import { cookies } from './request'; async function load() { 'use cache'; return cookies() }`,
    `import * as request from 'next/headers'; async function load() { 'use cache'; return request.draftMode() }`,
  ],
  invalid: [
    {
      code: `'use cache: private'; ${imports} export async function load() { 'use cache: my-own-thing'; return cookies() }`,
      errors: [error('cookies', 'use cache: my-own-thing')],
    },
    {
      code: `'use cache: my-own-thing'; ${imports} export { load }; const load = async () => readHeaders()`,
      errors: [error('headers', 'use cache: my-own-thing')],
    },
    {
      code: `${imports} async function load() { 'use cache'; return (await cookies()).get('theme') }`,
      errors: [error('cookies', 'use cache')],
    },
    {
      code: `'use cache: remote'; ${imports} export { load as read }; const load = async () => readHeaders()`,
      errors: [error('headers', 'use cache: remote')],
    },
    {
      code: `'use cache'; import * as request from 'next/headers'; export default async () => request['cookies']()`,
      errors: [error('cookies', 'use cache')],
    },
    {
      code: `${imports} async function outer() { 'use cache: private'; return async () => { 'use cache'; return readHeaders() } }`,
      errors: [error('headers', 'use cache')],
    },
    {
      languageOptions: { parser: tseslint.parser },
      code: `'use cache'; ${imports} export const load = (async () => cookies()) satisfies Function`,
      errors: [error('cookies', 'use cache')],
    },
  ],
})
