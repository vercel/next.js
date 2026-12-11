import type { Node } from 'estree'

// TypeScript assertions don't change the value of an expression.
const typeWrappers = new Set([
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
  'TSNonNullExpression',
  'TSInstantiationExpression',
])
export function unwrapTypeExpression(node: Node): Node {
  while (
    typeWrappers.has(node.type) &&
    'expression' in node &&
    typeof node.expression === 'object'
  ) {
    node = node.expression
  }
  return node
}
