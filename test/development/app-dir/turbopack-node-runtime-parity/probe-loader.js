const path = require('path')
const { isMainThread } = require('worker_threads')

// Each `.probe` file is JSON that tells this loader which part of the loader
// API to exercise. The loader reports what happened as the default export, so
// the pages can render it.
module.exports = function probeLoader(source) {
  const callback = this.async()
  const input = JSON.parse(source)

  if (input.throw) {
    throw new Error(input.throw)
  }

  const result = { isMainThread, value: input.value }

  if (input.warning) {
    this.emitWarning(new Error(input.warning))
  }

  const done = () => callback(null, `export default ${JSON.stringify(result)}`)

  if (input.resolve) {
    this.getResolve()(this.context, input.resolve, (err, resolved) => {
      result.resolved = err ? 'not-found' : path.basename(resolved)
      done()
    })
  } else {
    done()
  }
}
