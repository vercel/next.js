// A CSS loader that inlines `shared.json`, read straight from disk the way
// Tailwind CSS reads its own `@import`s, and reports it to Turbopack only once
// it is done. `early.css` and `late.css` both use it.
//
// The test coordinates with the loader through a directory next to the project
// (not an env var, since env reads are tracked as loader dependencies):
// - `active-<name>`: after reading, write `read-<name>` and wait for
//   `edited-<name>`.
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
  const shared = path.join(path.dirname(this.resourcePath), 'shared.json')

  fs.mkdirSync(syncDir, { recursive: true })
  fs.appendFileSync(path.join(syncDir, 'runs.log'), `${name}\n`)
  const css = JSON.parse(fs.readFileSync(shared, 'utf8')).css

  const done = () => {
    this.addDependency(shared)
    callback(null, `${source}\n${css}\n`)
  }

  if (!fs.existsSync(path.join(syncDir, `active-${name}`))) {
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
      callback(new Error('Timed out waiting for the test to edit the file'))
    }
  }, 20)
}
