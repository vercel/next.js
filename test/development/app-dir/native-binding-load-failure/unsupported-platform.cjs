// Preloaded with `node --require`. Makes Next.js pick its bindings as if it ran
// on a platform that has no native bindings.
const os = require('os')

os.platform = () => 'freebsd'
os.arch = () => 'x64'
