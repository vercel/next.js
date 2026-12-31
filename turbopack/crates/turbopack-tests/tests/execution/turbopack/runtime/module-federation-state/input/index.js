import { loadPage } from '../../../__helpers__/browser.js'

const fs = require('fs')
const os = require('os')
const path = require('path')

function createIsolatedRuntime(runtimePath, sourcePath, chunkPath, moduleId) {
  const resolved = eval('require').resolve(runtimePath)
  delete eval('require').cache[resolved]
  const createRuntime = eval('require')(runtimePath)
  fs.writeFileSync(
    chunkPath,
    `module.exports = [${JSON.stringify(moduleId)}, function (context, module) { module.exports = context.B }];\n`
  )
  const runtime = createRuntime(sourcePath)
  runtime.c(chunkPath)
  return runtime.m(moduleId).exports
}

it('isolates module federation state between runtimes', () => {
  // The harness executes from the fixture root and emits this run's runtime in output/.
  // Keep its original cache entry intact while instantiating independent copies.
  const runtimePath = path.join(
    process.cwd(),
    'output',
    '[turbopack]_runtime.js'
  )
  const nativeRequire = eval('require')
  const originalRuntime = nativeRequire.cache[runtimePath]
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-federation-state-'))

  try {
    const first = createIsolatedRuntime(
      runtimePath,
      'first-runtime',
      path.join(tempDir, 'first.js'),
      'first-module'
    )
    const second = createIsolatedRuntime(
      runtimePath,
      'second-runtime',
      path.join(tempDir, 'second.js'),
      'second-module'
    )

    first.shareScopes.default = { react: {} }
    first.initScopes.default = ['first']
    first.remoteInitializations.catalog = Promise.resolve('first')

    expect(second).not.toBe(first)
    expect(second.shareScopes.default).toBeUndefined()
    expect(second.initScopes.default).toBeUndefined()
    expect(second.remoteInitializations.catalog).toBeUndefined()
  } finally {
    if (originalRuntime) nativeRequire.cache[runtimePath] = originalRuntime
    else delete nativeRequire.cache[runtimePath]
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

it('loads a local chunk through the Node URL loader with the script flag', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-local-script-'))
  const chunkPath = path.join(tempDir, 'script.js')
  const relativeUrl = path
    .relative(__turbopack_runtime_root__, chunkPath)
    .split(path.sep)
    .join('/')
  try {
    fs.writeFileSync(
      chunkPath,
      'globalThis.turbopackLocalScriptLoaded = true; module.exports = [];'
    )
    await __turbopack_load_by_url__(relativeUrl, true)
    expect(globalThis.turbopackLocalScriptLoaded).toBe(true)
  } finally {
    delete globalThis.turbopackLocalScriptLoaded
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

it('keeps bundled browser chunk promises stable, retries rejected loads and shares raw values', async () => {
  const externalFixture = path.join(
    process.cwd(),
    'output',
    'browser',
    'federation-loader-fixture.js'
  )
  const extensionlessFixture = externalFixture.replace(/\.js$/, '')
  fs.writeFileSync(externalFixture, 'self.loadedExternalFixture = true;')
  fs.writeFileSync(
    extensionlessFixture,
    'self.loadedExtensionlessFixture = true;'
  )
  try {
    const page = loadPage(import.meta.url)
    expect(await page.waitForMessage({ from: 'loader' })).toEqual({
      pendingIsStable: true,
      loadDidNotRegister: true,
      completedIsStable: true,
      initiallyRegisteredIsStable: true,
      extensionlessLoaded: true,
      rejectedTwice: true,
      sharedValueIsRaw: true,
    })
    expect(page.errors).toEqual([])
  } finally {
    fs.rmSync(externalFixture, { force: true })
    fs.rmSync(extensionlessFixture, { force: true })
  }
})
