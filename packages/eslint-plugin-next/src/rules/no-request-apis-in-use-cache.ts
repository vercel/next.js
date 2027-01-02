import { defineRule } from '../utils/define-rule'
import {
  getFileCacheDirective,
  getInlineDirective,
  isFunction,
} from '../utils/cache-directives'
import { isCacheDirective } from '../utils/is-cache-directive'
import { getImportedCalls } from '../utils/imported-calls'

const url = 'https://nextjs.org/docs/messages/next-request-in-use-cache'

export default defineRule({
  meta: {
    type: 'problem',
    docs: {
      description: 'Prevent request API calls inside shared cached functions.',
      recommended: true,
      url,
    },
    schema: [],
    messages: {
      requestInCache:
        '`{{name}}()` cannot be read inside `{{directive}}`. Read it outside the cached function and pass the value you need as an argument. See: ' +
        url,
    },
  },
  create(context) {
    const { sourceCode } = context
    const fileDirective = getFileCacheDirective(sourceCode.ast)
    return {
      'Program:exit'() {
        for (const { call, name } of getImportedCalls(
          sourceCode,
          'next/headers',
          ['cookies', 'headers']
        )) {
          // A callback can execute elsewhere. Only check the immediate function.
          const fn = sourceCode.getAncestors(call).reverse().find(isFunction)
          const directive = fn && (getInlineDirective(fn) ?? fileDirective(fn))
          if (
            isCacheDirective(directive) &&
            directive !== 'use cache: private'
          ) {
            context.report({
              node: call,
              messageId: 'requestInCache',
              data: { name, directive },
            })
          }
        }
      },
    }
  },
})
