// A CSS loader that inlines a sidecar file, read straight from disk the way
// Tailwind CSS reads its own `@import`s, and reports it to Turbopack only once
// it is done. `dep.css` reports the sidecar with `addDependency`, `ctx.css`
// reports the root of its nested directory with `addContextDependency`.
//
// The test coordinates with the loader through a directory next to the project
// (not an env var, since env reads are tracked as loader dependencies):
// - `active`: after reading, write `read-<name>` and wait for `edited`
// - `runs.log`: one line per loader run
const fs = require('fs')
const path = require('path')

const SYNC_TIMEOUT_MS = 60_000

module.exports = function (source) {
  const callback = this.async()
  const syncDir = `${this.rootContext}.sync`
  const name = path.basename(this.resourcePath, '.css')
  const appDir = path.dirname(this.resourcePath)
  const sidecar =
    name === 'ctx'
      ? path.join(appDir, 'ctx', 'nested', 'inner.txt')
      : path.join(appDir, 'sidecar.txt')

  fs.mkdirSync(syncDir, { recursive: true })
  fs.appendFileSync(path.join(syncDir, 'runs.log'), `${name}\n`)
  const content = fs.readFileSync(sidecar, 'utf8')

  const done = () => {
    if (name === 'ctx') {
      this.addContextDependency(path.join(appDir, 'ctx'))
    } else {
      this.addDependency(sidecar)
    }
    callback(null, `${source}\n${content}`)
  }

  if (!fs.existsSync(path.join(syncDir, 'active'))) {
    done()
    return
  }
  fs.writeFileSync(path.join(syncDir, `read-${name}`), '')
  const deadline = Date.now() + SYNC_TIMEOUT_MS
  const interval = setInterval(() => {
    if (fs.existsSync(path.join(syncDir, 'edited'))) {
      clearInterval(interval)
      done()
    } else if (Date.now() > deadline) {
      clearInterval(interval)
      callback(new Error('Timed out waiting for the test to edit the sidecar'))
    }
  }, 20)
}
