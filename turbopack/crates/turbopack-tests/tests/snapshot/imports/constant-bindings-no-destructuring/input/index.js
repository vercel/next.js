// The target doesn't support destructuring, so the bindings captured from one namespace are
// declared as separate property reads instead of a shared `var { ... } = ns`.
import { first, second, third } from './module.js'

console.log(first, second, third)
