import type {
  Node,
  Program,
  FunctionDeclaration,
  FunctionExpression,
  ArrowFunctionExpression,
} from 'estree'

import { isCacheDirective } from './is-cache-directive'

type FunctionNode =
  | FunctionDeclaration
  | FunctionExpression
  | ArrowFunctionExpression

export function isFunction(node: Node): node is FunctionNode {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  )
}

function getDirective(body: Program['body']) {
  for (const statement of body) {
    if (!('directive' in statement) || typeof statement.directive !== 'string')
      break
    const { value } = statement.expression
    if (value === 'use server' || isCacheDirective(value)) return value
  }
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

function getExportedNodes(program: Program) {
  const cached = new Set<Node>()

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

export function getInlineDirective(fn: FunctionNode) {
  return fn.body.type === 'BlockStatement'
    ? getDirective(fn.body.body)
    : undefined
}

export function getFileCacheDirective(program: Program) {
  const file = getDirective(program.body)
  const exported = isCacheDirective(file) ? getExportedNodes(program) : null
  return (fn: FunctionNode) => (exported?.has(fn) ? file : undefined)
}
