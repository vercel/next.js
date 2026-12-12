import { fnExprDep } from './library/fn-expr.js'

// The parentheses make this a function expression rather than a declaration.
export default (function () {
  return fnExprDep()
})

export const name = 'fn-expr'
