const fs = require('fs')
const path = require('path')

// Reads files that Turbopack doesn't know about and reports them as
// dependencies only afterwards, like Tailwind CSS does: a file
// (`addDependency`), a directory (`addContextDependency`) and a file that
// doesn't exist (`addMissingDependency`). The build output proves that the
// loader saw their content.
module.exports = function depsLoader(source) {
  const dir = path.join(path.dirname(this.resourcePath), 'deps')
  const file = path.join(dir, 'file.txt')
  const contextDir = path.join(dir, 'context')
  const missing = path.join(dir, 'missing.txt')

  const fileContent = fs.readFileSync(file, 'utf8').trim()
  const contextContent = fs
    .readFileSync(path.join(contextDir, 'nested', 'inner.txt'), 'utf8')
    .trim()
  const missingContent = fs.existsSync(missing)
    ? fs.readFileSync(missing, 'utf8').trim()
    : 'missing-dependency-absent'

  this.addDependency(file)
  this.addContextDependency(contextDir)
  this.addMissingDependency(missing)

  return source
    .replace('__FILE_DEPENDENCY__', fileContent)
    .replace('__CONTEXT_DEPENDENCY__', contextContent)
    .replace('__MISSING_DEPENDENCY__', missingContent)
}
