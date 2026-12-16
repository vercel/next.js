const { execFileSync } = require('node:child_process')
const fs = require('node:fs')

// Under Turbo, `build` depends on `build:code`, `build:docs`, and
// `build:devtools`, which write directly to disjoint paths under `dist/`.
// Direct package builds (without Turbo prerequisites) run `taskr release`.
if (
  !process.env.TURBO_HASH ||
  !fs.existsSync('dist/bin/next') ||
  !fs.existsSync('dist/docs/llms.txt') ||
  !fs.existsSync('dist/compiled/next-devtools/index.js')
) {
  execFileSync(process.execPath, [require.resolve('taskr/cli'), 'release'], {
    stdio: 'inherit',
  })
}
