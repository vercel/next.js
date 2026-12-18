import { RuleTester } from 'eslint'
import { rules } from '@next/eslint-plugin-next'
import tseslint from 'typescript-eslint'

const rule = rules['require-await']
const directives = [
  'use cache',
  'use cache: remote',
  'use cache: private',
  'use cache: my-own-thing',
]

// The remaining report should keep the base rule's location and suggestion.
function invalid(code: string, line: number, output: string) {
  return {
    code,
    errors: [
      {
        messageId: 'missingAwait',
        line,
        suggestions: [{ messageId: 'removeAsync', output }],
      },
    ],
  }
}

new RuleTester({
  languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
}).run('@next/next/require-await', rule, {
  valid: [
    ...directives.flatMap((directive) => [
      `export async function Footer() { 'use strict'; '${directive}'; return <footer /> }`,
      `'${directive}'; export default async () => 1`,
    ]),
    `'use cache'; export { load as read }; const load = async function () { return 1 }`,
    `'use cache'; async function load() { return 1 } export default load`,
    `'use cache'; export const a = async () => 1, b = async () => 2`,
    `async function outer() { await work(); return async () => { 'use cache'; return 1 } }`,
    `async function empty() {} async function* items() { yield 1 }`,
  ],
  invalid: [
    invalid(
      `export async function load() { return Promise.resolve(1) }`,
      1,
      `export function load() { return Promise.resolve(1) }`
    ),
    invalid(
      `async function load() { 'use cache';\n const helper = async () => 1; return helper() }`,
      2,
      `async function load() { 'use cache';\n const helper = () => 1; return helper() }`
    ),
    invalid(
      `'use cache'; export async function load() { return 1 }\nasync function helper() { return 2 }`,
      2,
      `'use cache'; export async function load() { return 1 }\nfunction helper() { return 2 }`
    ),
    invalid(
      `'use cache'; export { load } from './other';\nconst load = async () => 1`,
      2,
      `'use cache'; export { load } from './other';\nconst load = () => 1`
    ),
    invalid(
      `'use cache'; export const wrapped = wrap(async () => 1)`,
      1,
      `'use cache'; export const wrapped = wrap(() => 1)`
    ),
    ...[
      `work(); 'use cache'`,
      `('use cache')`,
      `'use cache:remote'`,
      `'use cache: '`,
      `'use cache: my_thing'`,
      `'use cache: my-own-thing '`,
      `'use server'`,
    ].map((body) =>
      invalid(
        `async function f() { ${body}; return 1 }`,
        1,
        `function f() { ${body}; return 1 }`
      )
    ),
  ],
})

new RuleTester({
  languageOptions: {
    parser: tseslint.parser,
    parserOptions: {
      projectService: { allowDefaultProject: ['case.ts'] },
      tsconfigRootDir: __dirname,
    },
  },
}).run('@next/next/require-await (type checked)', rule, {
  valid: [
    {
      filename: 'case.ts',
      options: [{ typeChecked: true }],
      code: `'use cache';
      declare function read(): Promise<number>;
      const helper = async () => read();
      async function other() { return read() }
      export const cached = (async () => 1) satisfies () => Promise<number>;`,
    },
  ],
  invalid: [
    {
      filename: 'case.ts',
      options: [{ typeChecked: true }],
      ...invalid(
        `export async function f() { log(); 'use cache'; return 1 }`,
        1,
        `export function f() { log(); 'use cache'; return 1 }`
      ),
    },
    {
      filename: 'case.ts',
      options: [{ typeChecked: true }],
      ...invalid(
        `'use cache'; export type { helper };\nasync function helper(): Promise<number> { return 1 }`,
        2,
        `'use cache'; export type { helper };\nfunction helper(): number { return 1 }`
      ),
    },
  ],
})
