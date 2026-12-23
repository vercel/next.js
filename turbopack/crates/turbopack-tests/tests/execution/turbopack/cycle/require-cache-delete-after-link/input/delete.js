const { log } = require('./log.js')

log.push('delete')
// `target.js` can be split into several modules, and `require.resolve` only gives the id of one.
const ids = Object.keys(require.cache).filter((id) => id.includes('target.js'))
if (ids.length === 0) throw new Error('target.js is not in require.cache')
for (const id of ids) delete require.cache[id]
