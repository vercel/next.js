import type { Node } from 'estree'
import { getPropertyName } from '@eslint-community/eslint-utils'

import { defineRule } from '../utils/define-rule'
import { getInlineDirective, isFunction } from '../utils/cache-directives'
import { getImportedCalls } from '../utils/imported-calls'
import { NAVIGATION_APIS } from '../utils/navigation-apis'

const url =
  'https://nextjs.org/docs/app/api-reference/functions/redirect#behavior'

const SCHEDULERS = new Set([
  'setTimeout',
  'setInterval',
  'requestAnimationFrame',
  'requestIdleCallback',
  'queueMicrotask',
  'addEventListener',
])

// JSX nodes are not part of the ESTree types.
type Loose = { type: string; name?: unknown }

// `<button onClick={value}>`: the value of an `on…` prop.
function isEventProp(ancestors: readonly Loose[]) {
  const [attribute, container] = ancestors.slice(-2)
  if (
    container?.type !== 'JSXExpressionContainer' ||
    attribute?.type !== 'JSXAttribute'
  )
    return false
  const { name } = attribute
  return (
    typeof name === 'object' &&
    name !== null &&
    'type' in name &&
    name.type === 'JSXIdentifier' &&
    'name' in name &&
    typeof name.name === 'string' &&
    /^on[A-Z]/.test(name.name)
  )
}

// `setTimeout(value)`, `window.setTimeout(value)`, `el.addEventListener('click', value)`.
function isScheduled(node: Node, call: Node | undefined) {
  if (
    call?.type !== 'CallExpression' ||
    !call.arguments.some((argument) => argument === node)
  )
    return false
  const name =
    call.callee.type === 'Identifier'
      ? call.callee.name
      : call.callee.type === 'MemberExpression'
        ? getPropertyName(call.callee)
        : null
  return name !== null && SCHEDULERS.has(name)
}

export default defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Prevent `redirect()`, `notFound()` and similar calls in event handlers and timers.',
      recommended: true,
      url,
    },
    schema: [],
    messages: {
      eventHandler:
        '`{{name}}()` has no effect in an event handler or a timer. It works while rendering, in Server Actions and in Route Handlers. To navigate from an event handler, use `useRouter()`. See: ' +
        url,
    },
  },
  create(context) {
    const { sourceCode } = context

    // Where a function is used: as itself, and under the name it is declared with.
    function* uses(fn: Node): Generator<Node> {
      yield fn
      const parent = sourceCode.getAncestors(fn).at(-1)
      const declaration =
        fn.type === 'FunctionDeclaration'
          ? fn
          : parent?.type === 'VariableDeclarator' && parent.init === fn
            ? parent
            : null
      if (!declaration) return
      for (const variable of sourceCode.getDeclaredVariables(declaration)) {
        if (variable.scope.type === 'function-expression-name') continue
        for (const reference of variable.references) {
          if (reference.isRead()) yield reference.identifier
        }
      }
    }

    return {
      'Program:exit'() {
        for (const { call, name } of getImportedCalls(
          sourceCode,
          'next/navigation',
          NAVIGATION_APIS
        )) {
          const fn = sourceCode.getAncestors(call).reverse().find(isFunction)
          // A Server Action passed as an `on…` prop may redirect.
          if (!fn || getInlineDirective(fn) === 'use server') continue
          for (const use of uses(fn)) {
            const ancestors = sourceCode.getAncestors(use)
            if (isEventProp(ancestors) || isScheduled(use, ancestors.at(-1))) {
              context.report({
                node: call,
                messageId: 'eventHandler',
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
