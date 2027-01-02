import { read, call } from './a.js'

// Runs while `a.js` is still evaluating: its function declarations are hoisted and callable,
// and they read `b.js`, which has already finished evaluating.
export const readResult = read()
export const callResult = call()
