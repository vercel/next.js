// Mirrors the code generated for an async module, but passes the promise returned by `require()`
// to the async dependency handler while the dependency is still pending. Generated imports pass
// the module promise instead.
const dependency = require('./async-queue-reject.js')

__turbopack_context__.a(async (handleAsyncDependencies, asyncResult) => {
  try {
    const deps = handleAsyncDependencies([dependency])
    if (deps.then) (await deps)()
    asyncResult()
  } catch (e) {
    asyncResult(e)
  }
}, true)
