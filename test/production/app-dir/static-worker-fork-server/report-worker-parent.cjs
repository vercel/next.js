// Preloaded into every process of the build. Static workers (the only ones with
// this variable) report whether the fork server's helper process or
// `next build` itself is their parent. Linux only.
const { appendFileSync, readFileSync } = require('fs')
const { join } = require('path')

if (process.env.__NEXT_PRERENDER_CLIENT_ASSET_SUFFIX !== undefined) {
  const parent = readFileSync(`/proc/${process.ppid}/cmdline`, 'utf8')
  appendFileSync(
    join(__dirname, 'worker-parents.txt'),
    parent.includes('fork-server-child') ? 'fork-server\n' : 'main\n'
  )
}
