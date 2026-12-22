const fs = require('node:fs')
const Module = require('node:module')
const path = require('node:path')

// The test harness and CI use these to select specific bindings, which would
// bypass the fallback under test.
delete process.env.NEXT_DISABLE_SWC_WASM
delete process.env.NEXT_TEST_WASM
delete process.env.NEXT_TEST_WASM_DIR
delete process.env.NEXT_TEST_NATIVE_DIR
delete process.env.__INTERNAL_CUSTOM_TURBOPACK_BINDINGS
process.env.NEXT_TELEMETRY_DISABLED = '1'
process.env.NEXT_IGNORE_INCORRECT_LOCKFILE = '1'

// Simulate native bindings that are installed but can't be loaded, e.g. because
// they are blocked by an OS policy.
const originalLoad = Module._load
Module._load = function (request, ...args) {
  if (/^@next\/swc-(?!wasm-)/.test(request) || /\.node$/.test(request)) {
    const error = new Error('native SWC is blocked')
    error.code = 'ERR_DLOPEN_FAILED'
    throw error
  }
  return originalLoad.call(this, request, ...args)
}

// With NEXT_SKIP_ISOLATE, `next` resolves to the repository's own package. It
// can't resolve this fixture's WASM package and must not be written to.
const nextDirectory = path.dirname(require.resolve('next/package.json'))
if (!nextDirectory.startsWith(__dirname + path.sep)) {
  throw new Error('This test requires an isolated install of Next.js')
}

// An existing directory stops Next.js from downloading the WASM package, so
// only the installed package can satisfy the fallback.
const downloadDirectory = path.join(nextDirectory, 'wasm/@next/swc-wasm-nodejs')
fs.mkdirSync(downloadDirectory, { recursive: true })

async function main() {
  const { loadBindings } = require('next/dist/build/swc')
  const bindings = await loadBindings()

  console.log(
    JSON.stringify({
      isWasm: bindings.isWasm,
      output: bindings.transformSync('', {}),
      downloadedFiles: fs.readdirSync(downloadDirectory),
    })
  )
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
