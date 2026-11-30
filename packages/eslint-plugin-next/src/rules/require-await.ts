import type { ESLint, Rule } from 'eslint'
import type { Node, Program } from 'estree'
import { defineRule } from '../utils/define-rule'

function hasCacheDirective(body: Program['body']) {
  for (const statement of body) {
    if (
      !('directive' in statement) ||
      typeof statement.directive !== 'string'
    ) {
      break
    }
    const { value } = statement.expression
    if (
      value === 'use cache' ||
      value === 'use cache: remote' ||
      value === 'use cache: private'
    ) {
      return true
    }
  }
  return false
}

// TypeScript assertions don't change the value being exported.
const typeWrappers = new Set([
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
  'TSNonNullExpression',
  'TSInstantiationExpression',
])
function unwrap(node: Node): Node {
  while (
    typeWrappers.has(node.type) &&
    'expression' in node &&
    typeof node.expression === 'object'
  ) {
    node = node.expression
  }
  return node
}

function getCachedExports(program: Program) {
  const cached = new Set<Node>()
  if (!hasCacheDirective(program.body)) return cached

  // Collect local value exports first: the declaration may follow its export.
  const names = new Set<string>()
  for (const statement of program.body) {
    if (statement.type === 'ExportDefaultDeclaration') {
      const value = unwrap(statement.declaration)
      if (value.type === 'Identifier') names.add(value.name)
      else cached.add(value)
    } else if (
      statement.type === 'ExportNamedDeclaration' &&
      !statement.source &&
      !('exportKind' in statement && statement.exportKind === 'type')
    ) {
      for (const specifier of statement.specifiers) {
        if (
          specifier.local.type === 'Identifier' &&
          !('exportKind' in specifier && specifier.exportKind === 'type')
        ) {
          names.add(specifier.local.name)
        }
      }
    }
  }

  for (const statement of program.body) {
    const exported = statement.type === 'ExportNamedDeclaration'
    const decl = exported ? statement.declaration : statement
    if (decl?.type === 'FunctionDeclaration') {
      if (exported || names.has(decl.id.name)) cached.add(decl)
    } else if (decl?.type === 'VariableDeclaration') {
      for (const { id, init } of decl.declarations) {
        if (
          init &&
          id.type === 'Identifier' &&
          (exported || names.has(id.name))
        ) {
          cached.add(unwrap(init))
        }
      }
    }
  }
  return cached
}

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
    const cachedExports = getCachedExports(context.sourceCode.ast)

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
              (node.type === 'FunctionDeclaration' ||
                node.type === 'FunctionExpression' ||
                node.type === 'ArrowFunctionExpression') &&
              (cachedExports.has(node) ||
                (node.body.type === 'BlockStatement' &&
                  hasCacheDirective(node.body.body)))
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
