#!/usr/bin/env node
// Smoke-test a next-swc native addon by loading it directly.
//
// Usage: node scripts/native-addon-smoke-test.js <addon.node> <triple> [glibc]
//   <triple>  expected getTargetTriple(), e.g. x86_64-unknown-linux-gnu
//   [glibc]   if given, the glibc version the runtime must have (e.g. 2.28)
//
// The addon is loaded with process.dlopen and RTLD_NOW, not through `next`:
// next silently falls back to the wasm bindings when the native addon fails to
// load. RTLD_NOW resolves every symbol up front, so a missing glibc symbol or
// version fails here instead of on first use.
//
// Used by scripts/native-addon-glibc-runtime-test.sh, which runs it on the
// oldest glibc we support.

const os = require('os')
const path = require('path')
const assert = require('assert')

const [addonPath, expectedTriple, expectedGlibc] = process.argv.slice(2)
if (!addonPath || !expectedTriple) {
  console.error(
    'usage: native-addon-smoke-test.js <addon.node> <triple> [glibc]'
  )
  process.exit(2)
}

const header = process.report.getReport().header
console.log(
  `node ${process.version} (${process.arch}), glibc runtime ${header.glibcVersionRuntime}`
)
if (expectedGlibc) {
  assert.strictEqual(
    header.glibcVersionRuntime,
    expectedGlibc,
    `expected a glibc ${expectedGlibc} runtime, got ${header.glibcVersionRuntime}`
  )
}

const expectedArch = expectedTriple.startsWith('aarch64-') ? 'arm64' : 'x64'
assert.strictEqual(
  process.arch,
  expectedArch,
  `expected to run on ${expectedArch}, got ${process.arch}`
)

const mod = { exports: {} }
try {
  process.dlopen(mod, path.resolve(addonPath), os.constants.dlopen.RTLD_NOW)
} catch (err) {
  console.error(`FAIL: could not load ${addonPath}: ${err.message}`)
  process.exit(1)
}
const bindings = mod.exports

const triple = bindings.getTargetTriple()
assert.strictEqual(triple, expectedTriple, 'unexpected getTargetTriple()')
console.log(`getTargetTriple(): ${triple}`)

const minified = bindings.minifySync(
  Buffer.from(
    'export function add(first, second) { const total = first + second; return total }'
  ),
  Buffer.from(JSON.stringify({ compress: {}, mangle: true, module: true }))
)
assert.strictEqual(minified.code, 'export function add(n,r){return n+r}')

const transformed = bindings.transformSync(
  'const x: number = 1; export default x',
  true,
  Buffer.from(
    JSON.stringify({
      filename: 'input.ts',
      jsc: { parser: { syntax: 'typescript' }, target: 'es2015' },
    })
  )
)
assert.strictEqual(transformed.code, 'const x = 1;\nexport default x;\n')

console.log(`OK: ${addonPath} loads and transforms`)
