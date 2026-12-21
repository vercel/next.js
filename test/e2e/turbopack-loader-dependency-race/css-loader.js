// A CSS loader that inlines a sidecar file, read straight from disk the way
// Tailwind CSS reads its own `@import`s, and reports it to Turbopack only once
// it is done. `dep.css` reports the sidecar with `addDependency`, `ctx.css`
// reports the root of its nested directory with `addContextDependency`.
// `gone.css` reports its sidecar with `addDependency` too, but the sidecar
// might not exist (or get deleted while the loader runs). It lives outside of
// `app/`, so that Turbopack doesn't list its directory before the loader
// reports it. `early.css` and `late.css` both report the shared `shared.txt`
// with `addDependency`.
//
// The test coordinates with the loader through a directory next to the project
// (not an env var, since env reads are tracked as loader dependencies):
// - `active` (all loaders) or `active-<name>` (one loader): after reading,
//   write `read-<name>` and wait for `edited-<name>`. Each loader is released
//   on its own, so this works even when the loader pool runs one loader at a
//   time.
// - `runs.log`: one line per loader run
const fs = require('fs')
const path = require('path')

// Longer than the test's own wait, so a stuck test fails with its message
// first and releases the loader.
const SYNC_TIMEOUT_MS = 120_000

module.exports = function (source) {
  const callback = this.async()
  const syncDir = `${this.rootContext}.sync`
  const name = path.basename(this.resourcePath, '.css')
  const appDir = path.dirname(this.resourcePath)
  const sidecar =
    name === 'ctx'
      ? path.join(appDir, 'ctx', 'nested', 'inner.txt')
      : name === 'gone'
        ? path.join(this.rootContext, 'gone', 'sidecar.txt')
        : name === 'early' || name === 'late'
          ? path.join(appDir, 'shared.txt')
          : path.join(appDir, 'sidecar.txt')

  fs.mkdirSync(syncDir, { recursive: true })
  fs.appendFileSync(path.join(syncDir, 'runs.log'), `${name}\n`)
  const content =
    name === 'gone' && !fs.existsSync(sidecar)
      ? '.gone-missing { color: green; }\n'
      : fs.readFileSync(sidecar, 'utf8')

  const done = () => {
    if (name === 'ctx') {
      this.addContextDependency(path.join(appDir, 'ctx'))
    } else {
      this.addDependency(sidecar)
    }
    callback(null, `${source}\n${content}`)
  }

  if (
    !fs.existsSync(path.join(syncDir, 'active')) &&
    !fs.existsSync(path.join(syncDir, `active-${name}`))
  ) {
    done()
    return
  }
  fs.writeFileSync(path.join(syncDir, `read-${name}`), '')
  const deadline = Date.now() + SYNC_TIMEOUT_MS
  const interval = setInterval(() => {
    if (fs.existsSync(path.join(syncDir, `edited-${name}`))) {
      clearInterval(interval)
      done()
    } else if (Date.now() > deadline) {
      clearInterval(interval)
      callback(new Error('Timed out waiting for the test to edit the sidecar'))
    }
  }, 20)
}
