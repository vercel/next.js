// Evaluates `shared.js`, before `a.js` gets to its own import of it.
import './shared.js'
import { read } from './a.js'

export const result = read()
