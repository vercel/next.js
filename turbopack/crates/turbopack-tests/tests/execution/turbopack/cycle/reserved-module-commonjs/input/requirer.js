const id = require.resolve('./target.js')
const inspect = () => [
  id in require.cache,
  require.cache[id],
  Object.keys(require.cache).includes(String(id)),
]

exports.cachedBefore = inspect()
exports.required = require('./target.js')
exports.cachedAfter = inspect()
