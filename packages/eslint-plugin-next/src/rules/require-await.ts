import type { ESLint, Rule } from 'eslint'
import {
  getFileCacheDirective,
  getInlineDirective,
  isFunction,
} from '../utils/cache-directives'
import { isCacheDirective } from '../utils/is-cache-directive'
import { defineRule } from '../utils/define-rule'

function getBaseRule(typeChecked: boolean): Rule.RuleModule {
  if (typeChecked) {
    const tseslint =
      require('typescript-eslint') as typeof import('typescript-eslint')
    const plugin: ESLint.Plugin = tseslint.plugin
    return plugin.rules['require-await']
  }
  const { builtinRules } =
    require('eslint/use-at-your-own-risk') as typeof import('eslint/use-at-your-own-risk')
  return builtinRules.get('require-await')
}

export default defineRule({
  meta: {
    type: 'suggestion',
    docs: {
      description: 'Require await in async functions except cached functions.',
      recommended: false,
      url: 'https://nextjs.org/docs/app/api-reference/config/eslint#checking-async-functions',
    },
    hasSuggestions: true,
    messages: {
      missingAwait: "{{name}} has no 'await' expression.",
      removeAsync: "Remove 'async'.",
    },
    schema: [
      {
        type: 'object',
        properties: { typeChecked: { type: 'boolean' } },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    // Only the typed mode needs typescript-eslint and a TypeScript program.
    const baseRule = getBaseRule(context.options[0]?.typeChecked)
    const fileDirective = getFileCacheDirective(context.sourceCode.ast)

    // Filter reports rather than skipping visitors: each base rule tracks
    // await/return expressions in a stack of nested function scopes.
    return baseRule.create(
      Object.create(context, {
        options: { value: [] },
        report: {
          value(descriptor: Rule.ReportDescriptor) {
            const node = 'node' in descriptor && descriptor.node
            if (
              node &&
              isFunction(node) &&
              (fileDirective(node) ||
                isCacheDirective(getInlineDirective(node)))
            ) {
              return
            }
            context.report(descriptor)
          },
        },
      })
    )
  },
})
