import eagerImportDep from './library/eager-import.js'

// Reads the imported binding when the module is evaluated, even if `default`
// is unused.
export default eagerImportDep

export const name = 'eager-import'
