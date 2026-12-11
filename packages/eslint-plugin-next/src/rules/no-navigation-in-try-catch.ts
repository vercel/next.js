import type { Rule } from 'eslint'
import type { CatchClause, Node } from 'estree'

import { defineRule } from '../utils/define-rule'
import { isFunction } from '../utils/cache-directives'
import { getImportedCalls } from '../utils/imported-calls'
import { NAVIGATION_APIS } from '../utils/navigation-apis'

const url =
  'https://nextjs.org/docs/app/api-reference/functions/unstable_rethrow'

const contains = (outer: Node, inner: Node) =>
  outer.range![0] <= inner.range![0] && inner.range![1] <= outer.range![1]

export default defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Prevent `redirect()`, `notFound()` and similar calls from being swallowed by a `catch`.',
      recommended: true,
      url,
    },
    schema: [],
    messages: {
      caught:
        '`{{name}}()` works by throwing, and this `catch` swallows it. Call it outside the `try` block, or call `unstable_rethrow(error)` at the top of the `catch`. See: ' +
        url,
    },
  },
  create(context) {
    const { sourceCode } = context
    const throws: Rule.Node[] = []
    const enclosingFunction = (node: Node) =>
      sourceCode.getAncestors(node).reverse().find(isFunction)

    return {
      ThrowStatement(node) {
        throws.push(node)
      },
      'Program:exit'() {
        const passedOn = [
          ...throws,
          ...Array.from(
            getImportedCalls(sourceCode, 'next/navigation', [
              'unstable_rethrow',
            ]),
            ({ call }) => call
          ),
        ]
        // A `catch` passes the error on when it throws or calls
        // `unstable_rethrow` itself, not inside a callback.
        const passesOn = (handler: CatchClause) => {
          const fn = enclosingFunction(handler)
          return passedOn.some(
            (node) =>
              contains(handler.body, node) && enclosingFunction(node) === fn
          )
        }

        for (const { call, name } of getImportedCalls(
          sourceCode,
          'next/navigation',
          NAVIGATION_APIS
        )) {
          for (const ancestor of sourceCode.getAncestors(call).reverse()) {
            // A callback can run outside the `try` it is written in.
            if (isFunction(ancestor)) break
            if (
              ancestor.type === 'TryStatement' &&
              ancestor.handler &&
              contains(ancestor.block, call) &&
              !passesOn(ancestor.handler)
            ) {
              context.report({
                node: call,
                messageId: 'caught',
                data: { name },
              })
              break
            }
          }
        }
      },
    }
  },
})
