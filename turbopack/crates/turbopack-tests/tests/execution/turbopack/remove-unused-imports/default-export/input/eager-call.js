import { eagerCallDep } from './library/eager-call.js'

// Evaluated when the module is evaluated, even if `default` is unused.
export default eagerCallDep()

export const name = 'eager-call'
