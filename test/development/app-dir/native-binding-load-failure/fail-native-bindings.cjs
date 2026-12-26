// Preloaded with `node --require`. Makes loading the installed native bindings
// fail the way Node.js does when it cannot open an addon. This is independent
// of the platform, unlike the real causes (e.g. macOS code signing).
const originalDlopen = process.dlopen

process.dlopen = function dlopen(module, filename, ...rest) {
  if (/next-swc\.[^/\\]+\.node$/.test(filename)) {
    const error = new Error('simulated native addon load failure')
    error.code = 'ERR_DLOPEN_FAILED'
    throw error
  }
  return originalDlopen.call(this, module, filename, ...rest)
}
