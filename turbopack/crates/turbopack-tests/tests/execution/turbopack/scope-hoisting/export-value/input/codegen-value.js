'use strict'

// The argument contains references that code generation rewrites (`require`, `import()`), so the
// lowering has to find the statement after those rewrites.
__turbopack_export_value__({
  dep: require('./codegen-dep.js'),
  load: () => import('./codegen-dep.js'),
  resolved: require.resolve('./codegen-dep.js'),
})
